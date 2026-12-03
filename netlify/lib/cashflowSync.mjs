// Cashflow ← accounting sync (server side). Shared by netlify/functions/cashflow-erp-sync.mjs (button in
// Cashflow → Contabilidad) and netlify/functions/cashflow-erp-daily.mjs (scheduled every day).
// Reads QuickBooks Online (Celes US) and Siigo Nube (Biai) through their APIs, and every entity loaded in
// Board → Financials (Xeles included), and stores month figures, FX rates and the ERP invoices with their
// collections in the cashflow_erp_* tables (supabase/cashflow-erp.sql). The ERP reports go through the same
// importer and the same saved account mappings as Financials, so both show the same figures.

import erp from "./erp.cjs";
import { readSpreadsheet } from "../../src/sheetReader.js";
import { alignCodes, defaultChart, parseErpExport, prepareImport } from "../../src/erpImport.js";
import { ERP_ENTITIES, invoiceRowsFromQbo, invoiceRowsFromSiigo, rowFromEntry, rowFromHistory, rowFromImport } from "../../src/erpActuals.js";

const { ErpError } = erp;
export const FIRST_PERIOD = "2026-01"; // Cashflow horizon starts in January 2026.
const INVOICES_SINCE = "2025-01-01";

const pad = (n) => String(n).padStart(2, "0");
export const periodOf = (date) => `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}`;
const nextPeriod = (id) => { const [y, m] = id.split("-").map(Number); return m === 12 ? `${y + 1}-01` : `${y}-${pad(m + 1)}`; };
const prevPeriod = (id) => { const [y, m] = id.split("-").map(Number); return m === 1 ? `${y - 1}-12` : `${y}-${pad(m - 1)}`; };
const monthsBetween = (from, to) => { const out = []; for (let p = from; p <= to; p = nextPeriod(p)) out.push(p); return out; };

/** Entities, saved account maps and the latest Financials import per entity (for chart and known account codes). */
export async function loadContext(db) {
  const [entities, maps, entries] = await Promise.all([
    db.select("consolidation_entities", { order: "sort_order" }),
    db.select("consolidation_account_maps", { select: "entity_id,code,line,ic_entity" }),
    db.select("consolidation_entries", { select: "period_id,entity_id,kind,status,values", order: "period_id" }),
  ]);
  const mapsBy = {};
  for (const m of maps) (mapsBy[m.entity_id] ||= {})[m.code] = { line: m.line, ic_entity: m.ic_entity };
  const lastImport = {};
  for (const e of entries) if (e.kind === "input" && e.values?.import?.accounts?.length) lastImport[e.entity_id] = e.values.import;
  return { entities, mapsBy, entries, lastImport };
}

/** Financials → cashflow_erp_months (source "financials") and cashflow_erp_fx. Database reads only, no ERP calls. */
export async function syncFinancials(db, ctx, by) {
  const periods = await db.select("consolidation_periods", { select: "id,status,fx", order: "id" });
  const statusOf = Object.fromEntries(periods.map((p) => [p.id, p.status]));
  const now = new Date().toISOString();
  const rows = [];
  for (const e of ctx.entries) {
    if (e.period_id < "2025-12") continue;
    if (e.kind === "history" && e.entity_id === "consolidated") {
      const r = rowFromHistory(e.values || {});
      if (!r.bs && !r.pl) continue;
      rows.push({ entity_id: "group", period_id: e.period_id, source: "financials", status: "closed", currency: "USD", ...r, synced_at: now, synced_by: by });
      continue;
    }
    if (e.kind !== "input" || e.status !== "loaded") continue;
    const entity = ctx.entities.find((x) => x.id === e.entity_id);
    if (!entity || !ERP_ENTITIES.some((x) => x.id === entity.id)) continue;
    const r = rowFromEntry(e.values || {}, ctx.mapsBy[entity.id], { entity, entities: ctx.entities, periodId: e.period_id });
    if (!r.bs && !r.pl) continue;
    rows.push({ entity_id: entity.id, period_id: e.period_id, source: "financials", status: statusOf[e.period_id] === "closed" ? "closed" : "draft", currency: entity.currency, ...r, synced_at: now, synced_by: by });
  }
  // Rows of months or entities no longer loaded in Financials are removed.
  const existing = await db.select("cashflow_erp_months", { select: "entity_id,period_id", source: "eq.financials" });
  const keep = new Set(rows.map((r) => `${r.entity_id}|${r.period_id}`));
  for (const x of existing) {
    if (!keep.has(`${x.entity_id}|${x.period_id}`)) await db.remove("cashflow_erp_months", { entity_id: `eq.${x.entity_id}`, period_id: `eq.${x.period_id}`, source: "eq.financials" });
  }
  await db.upsert("cashflow_erp_months", rows, "entity_id,period_id,source");
  const fx = [];
  for (const p of periods) for (const [currency, r] of Object.entries(p.fx || {})) {
    if (Number(r?.avg) > 0 || Number(r?.close) > 0) fx.push({ period_id: p.id, currency, avg: Number(r.avg) || null, close: Number(r.close) || null, synced_at: now });
  }
  await db.upsert("cashflow_erp_fx", fx, "period_id,currency");
  return { rows: rows.length, fx: fx.length };
}

const toArrayBuffer = (buffer) => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);

/** One month of an entity's books straight from its ERP → cashflow_erp_months (source "qbo" or "siigo"). */
export async function syncErpMonth(db, ctx, entityId, periodId, by) {
  const connection = erp.connections[entityId];
  const entity = ctx.entities.find((x) => x.id === entityId);
  if (!connection || !entity) throw new ErpError(404, "Esta entidad no tiene conexión ERP.");
  let files, environment = null;
  if (connection.provider === "qbo") {
    const res = await erp.qboMonth(db, entityId, periodId);
    if (res.environment !== "production") throw new ErpError(409, "QuickBooks está conectado a sandbox (compañía de prueba): no se usa en el Cashflow.");
    files = res.files; environment = res.environment;
  } else {
    files = [await erp.siigoTrialBalance(periodId)];
  }
  const parsed = [];
  for (const f of files) {
    const sheets = f.sheets || await readSpreadsheet({ name: f.fileName, arrayBuffer: async () => toArrayBuffer(Buffer.from(f.contentBase64, "base64")) });
    parsed.push(parseErpExport(sheets, f.fileName, { periodId }));
  }
  const loaded = ctx.lastImport[entityId];
  const chart = loaded?.chart || defaultChart(entity);
  const maps = ctx.mapsBy[entityId] || {};
  const known = [...(loaded?.accounts || []).map((a) => a.code), ...Object.keys(maps)];
  const imp = alignCodes(prepareImport(parsed, { periodId, chart, by }), known, (loaded?.accounts || []).map((a) => a.group));
  const r = rowFromImport(imp, maps, { entity, entities: ctx.entities, periodId });
  const row = {
    entity_id: entityId, period_id: periodId, source: connection.provider, status: "erp", currency: entity.currency,
    ...r, detail: { ...r.detail, provider: connection.label, environment },
    synced_at: new Date().toISOString(), synced_by: by,
  };
  await db.upsert("cashflow_erp_months", [row], "entity_id,period_id,source");
  return { entityId, periodId, cash: r.bs?.cash ?? null, trialDifference: r.detail.trial_difference, unmapped: r.detail.unmapped };
}

/** ERP invoices since 2025 with their collections → cashflow_erp_invoices. */
export async function syncInvoices(db, entityId, by) {
  const connection = erp.connections[entityId];
  if (!connection) throw new ErpError(404, "Esta entidad no tiene conexión ERP.");
  let rows;
  if (connection.provider === "qbo") {
    const session = await erp.qboSession(db, entityId);
    if (session.environment !== "production") throw new ErpError(409, "QuickBooks está conectado a sandbox (compañía de prueba): no se usa en el Cashflow.");
    const [invoices, payments] = [
      await erp.qboQueryAll(db, entityId, "Invoice", `TxnDate >= '${INVOICES_SINCE}'`),
      await erp.qboQueryAll(db, entityId, "Payment", `TxnDate >= '${INVOICES_SINCE}'`),
    ];
    rows = invoiceRowsFromQbo(invoices, payments, entityId);
  } else {
    const invoices = await erp.siigoList("/v1/invoices", { date_start: INVOICES_SINCE });
    const vouchers = await erp.siigoList("/v1/vouchers", { date_start: INVOICES_SINCE });
    rows = invoiceRowsFromSiigo(invoices, vouchers, entityId);
  }
  const now = new Date().toISOString();
  await db.upsert("cashflow_erp_invoices", rows.map((r) => ({ ...r, synced_at: now, synced_by: by })), "entity_id,erp_id");
  // Invoices deleted or voided in the ERP since the last sync are removed.
  const existing = await db.select("cashflow_erp_invoices", { select: "erp_id", entity_id: `eq.${entityId}` });
  const keep = new Set(rows.map((r) => r.erp_id));
  for (const x of existing) if (!keep.has(x.erp_id)) await db.remove("cashflow_erp_invoices", { entity_id: `eq.${entityId}`, erp_id: `eq.${x.erp_id}` });
  return { entityId, invoices: rows.length, paid: rows.filter((r) => r.paid_date).length };
}

/**
 * Steps of a sync: Financials, the invoices of each ERP, then the ERP months: the current and previous month
 * always (books still moving), and every earlier month of the horizon not yet fetched.
 */
export async function planSteps(db, { today = new Date() } = {}) {
  const current = periodOf(today);
  const fetched = new Set((await db.select("cashflow_erp_months", { select: "entity_id,period_id", source: "in.(qbo,siigo)" })).map((r) => `${r.entity_id}|${r.period_id}`));
  const steps = [{ kind: "financials" }];
  const ids = Object.keys(erp.connections);
  for (const entityId of ids) steps.push({ kind: "invoices", entityId });
  const recent = [current, prevPeriod(current)];
  for (const periodId of recent) for (const entityId of ids) steps.push({ kind: "month", entityId, periodId });
  for (const periodId of monthsBetween(FIRST_PERIOD, prevPeriod(prevPeriod(current))).reverse()) {
    for (const entityId of ids) if (!fetched.has(`${entityId}|${periodId}`)) steps.push({ kind: "month", entityId, periodId });
  }
  return steps;
}

const stepLabel = (s) => (s.kind === "financials" ? "Financials" : s.kind === "invoices" ? `Facturas y cobros · ${s.entityId}` : `${s.entityId} · ${s.periodId}`);

/** Runs one step; returns a log entry (errors are caught and logged, so one failing ERP does not stop the rest). */
export async function runStep(db, ctx, step, by) {
  const started = Date.now();
  try {
    let result;
    if (step.kind === "financials") result = await syncFinancials(db, ctx, by);
    else if (step.kind === "invoices") result = await syncInvoices(db, step.entityId, by);
    else if (step.kind === "month") result = await syncErpMonth(db, ctx, step.entityId, step.periodId, by);
    else throw new ErpError(400, "Paso desconocido");
    return { step: stepLabel(step), ok: true, ms: Date.now() - started, result };
  } catch (e) {
    console.error(`[cashflow-erp] ${stepLabel(step)}: ${e instanceof ErpError ? `${e.status} ${e.message}` : e?.stack || e}`);
    const network = e instanceof TypeError && /fetch failed/i.test(e.message);
    const error = e instanceof ErpError ? e.message
      : network ? "No se pudo conectar con el servicio (error de red); se reintenta en la próxima sincronización."
        : e?.message ? `No se pudo leer el reporte: ${e.message}` : "Error inesperado (ver log de funciones de Netlify).";
    return { step: stepLabel(step), ok: false, ms: Date.now() - started, error };
  }
}

export const isStep = (s) => s && (s.kind === "financials"
  || (s.kind === "invoices" && erp.connections[s.entityId])
  || (s.kind === "month" && erp.connections[s.entityId] && /^\d{4}-(0[1-9]|1[0-2])$/.test(s.periodId || "") && s.periodId >= FIRST_PERIOD));

export async function startRun(db, trigger, by, steps) {
  return db.insert("cashflow_erp_runs", { trigger, started_by: by, planned: steps.length, log: [] });
}

export async function appendRun(db, runId, entries, finished = false) {
  const [run] = await db.select("cashflow_erp_runs", { id: `eq.${runId}`, limit: "1" });
  if (!run) return;
  const log = [...(run.log || []), ...entries];
  await db.update("cashflow_erp_runs", { id: `eq.${runId}` }, {
    log, ...(finished ? { finished_at: new Date().toISOString(), ok: log.every((x) => x.ok) } : {}),
  });
}
