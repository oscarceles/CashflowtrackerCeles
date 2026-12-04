// Board → Financials → «Documentos Xeles»: accounting documents uploaded for the entities without an ERP API (Xeles,
// CONTPAQi): balanza, auxiliar, estado de posición financiera (all months) and diario y pólizas. Used by
// netlify/functions/cashflow-erp-documents.mjs. Each file is read here with the same spreadsheet reader and importer
// as Financials and stored in public.cashflow_erp_documents (one per entity, month and kind; a new upload replaces it).
// The posición financiera comes as one file with every month (one sheet per month) and is stored month by month.
// Balanza › auxiliar › posición also give the month figures: a cashflow_erp_months row with source "upload".

import erp from "./erp.cjs";
import { readSpreadsheet } from "../../src/sheetReader.js";
import { alignCodes, defaultChart, parseErpExport, prepareImport } from "../../src/erpImport.js";
import { rowFromImport } from "../../src/erpActuals.js";
import { lastDayOf } from "../../src/erpImport.js";
import { DOC_ENTITIES, DOC_KINDS, FIGURES_ORDER, checkPeriod, importTotals, parseAuxiliar, parseEntries, summarizeEntries } from "../../src/contpaqDocs.js";

const { ErpError } = erp;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const SQL_HINT = "Falta ejecutar supabase/cashflow-erp-documents.sql en Supabase.";

const toArrayBuffer = (buffer) => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);

async function readFile(file) {
  const name = String(file?.fileName || "archivo.xlsx").slice(0, 200);
  if (!/\.(xlsx|xlsm|csv|tsv|txt)$/i.test(name)) throw new ErpError(400, `${name}: exporta el reporte de CONTPAQi a Excel (.xlsx) o .csv (el .xls antiguo no se puede leer).`);
  const buffer = Buffer.from(String(file?.contentBase64 || ""), "base64");
  if (!buffer.length) throw new ErpError(400, `${name}: el archivo está vacío.`);
  if (buffer.length > MAX_FILE_BYTES) throw new ErpError(413, `${name}: el archivo pasa de 4 MB; exporta solo el mes.`);
  const sheets = await readSpreadsheet({ name, arrayBuffer: async () => toArrayBuffer(buffer) });
  return { name, sheets };
}

/** Stored import (same as Financials) of a balanza, auxiliar or posición financiera, with its month figures. */
function importOf(ctx, entity, periodId, kind, files, by) {
  const parsed = files.map((f) => parseErpExport(f.sheets, f.name, { periodId }));
  const expected = { balanza: ["table"], auxiliar: ["ledger"] }[kind];
  for (const p of parsed) {
    if (!expected.includes(p.format)) {
      const seen = p.format === "statement" ? "un estado financiero presentado (usa «Posición financiera»)" : p.format === "ledger" ? "un auxiliar de cuentas (usa «Auxiliar»)" : "una balanza de comprobación (usa «Balanza»)";
      throw new ErpError(400, `${p.file}: parece ${seen}.`);
    }
    const wrong = checkPeriod(p.meta, periodId);
    if (wrong && kind !== "auxiliar") throw new ErpError(400, `${p.file}: ${wrong}`);
  }
  // An auxiliar for several months is fine as long as it ends on the month end (balances at the close).
  if (kind === "auxiliar" && parsed[0].meta?.to && checkPeriod(parsed[0].meta, periodId)) throw new ErpError(400, `${parsed[0].file}: ${checkPeriod(parsed[0].meta, periodId)}`);
  // Results accounts accumulate from the start of the report: one starting in an earlier year mixes that year's results.
  if (kind === "auxiliar" && parsed[0].meta?.from && parsed[0].meta.from < `${periodId.slice(0, 4)}-01-01`) {
    throw new ErpError(400, `${parsed[0].file}: empieza el ${parsed[0].meta.from}; exporta el auxiliar del 01/Ene/${periodId.slice(0, 4)} al cierre del mes para que los resultados sean los del año.`);
  }
  const loaded = ctx.lastImport[entity.id];
  const chart = loaded?.chart || defaultChart(entity);
  const maps = ctx.mapsBy[entity.id] || {};
  const known = [...(loaded?.accounts || []).map((a) => a.code), ...Object.keys(maps)];
  const imp = alignCodes(prepareImport(parsed, { periodId, chart, by }), known, (loaded?.accounts || []).map((a) => a.group));
  const r = rowFromImport(imp, maps, { entity, entities: ctx.entities, periodId });
  return { imp, r };
}

/**
 * Estado de posición financiera with every month of the year (CONTPAQi: one sheet per month, "Posición Financiera,
 * Balance General al 31/Ene/2026"), optionally with an income statement with one column per month (ER 12 periodos).
 * Returns one stored import per month found, with its figures.
 */
export function positionMonths(ctx, entity, read, by, { until = new Date().toISOString().slice(0, 7) } = {}) {
  const bsByMonth = new Map();
  const plByMonth = new Map();
  const pad = (n) => String(n).padStart(2, "0");
  // Year of a sheet with month columns: its header dates, else a year written in the title or the sheet name.
  const yearOf = (p, sheet) => +(p.meta?.to || p.meta?.from || "").slice(0, 4)
    || +((sheet.rows || []).slice(0, 8).flat().concat(sheet.name).map((c) => String(c ?? "").match(/\b20\d{2}\b/)?.[0]).find(Boolean) || 0)
    || +until.slice(0, 4);
  for (const f of read) {
    for (const sheet of f.sheets) {
      let p;
      try { p = parseErpExport([sheet], f.name); } catch { continue; }
      if (p.format !== "statement") continue;
      // A sheet with one column per month (accumulated) gives every month up to the last one with data;
      // a sheet without columns is the month of its date ("Balance General al 31/Ene/2026").
      let months = [];
      if (p.columns?.length) { const y = yearOf(p, sheet); months = p.columns.map((m) => `${y}-${pad(m)}`); }
      else if (p.meta?.to && p.meta.to === lastDayOf(p.meta.to.slice(0, 7))) months = [p.meta.to.slice(0, 7)];
      for (const periodId of months) {
        if (periodId > until) continue;
        let q;
        try { q = parseErpExport([sheet], f.name, { periodId }); } catch { continue; }
        if (q.kind === "pl") {
          const m = +periodId.slice(5);
          if (!plByMonth.has(periodId) && q.accounts.some((a) => Math.abs(a.months?.[m] ?? 0) > 0.005 || (!a.months && Math.abs(a.balance) > 0.005))) plByMonth.set(periodId, q);
        } else if (!bsByMonth.has(periodId) && q.accounts.some((a) => a.leaf && Math.abs(a.balance) > 0.005)) bsByMonth.set(periodId, q);
      }
    }
  }
  if (!bsByMonth.size) throw new ErpError(400, "No se encontró ningún mes con posición financiera: el archivo debe traer una hoja por mes («Balance General al 31/Ene/2026») o una columna por mes con saldos.");
  const loaded = ctx.lastImport[entity.id];
  const chart = loaded?.chart || defaultChart(entity);
  const maps = ctx.mapsBy[entity.id] || {};
  const known = [...(loaded?.accounts || []).map((a) => a.code), ...Object.keys(maps)];
  const out = [];
  const skipped = [];
  for (const [periodId, bs] of [...bsByMonth.entries()].sort()) {
    try {
      const parsed = [bs];
      if (plByMonth.has(periodId)) parsed.push(plByMonth.get(periodId));
      const imp = alignCodes(prepareImport(parsed, { periodId, chart, by }), known, (loaded?.accounts || []).map((a) => a.group));
      out.push({ periodId, imp, r: rowFromImport(imp, maps, { entity, entities: ctx.entities, periodId }), withPl: parsed.length > 1 });
    } catch (e) { skipped.push(`${periodId}: ${e.message}`); }
  }
  if (!out.length) throw new ErpError(400, `No se pudo leer ningún mes: ${skipped[0]}`);
  out.skipped = skipped;
  return out;
}

const figuresSummary = (imp, r) => ({
  ...importTotals(imp), meta: imp.meta || null, basis: imp.basis, format: imp.format,
  cash: r.bs?.cash ?? null, revenue: r.pl?.ytd?.revenue ?? r.pl?.month?.revenue ?? null,
  trialDifference: r.detail.trial_difference, unmapped: r.detail.unmapped,
});

async function saveDocument(db, row) {
  try { await db.upsert("cashflow_erp_documents", [row], "entity_id,period_id,kind"); }
  catch (e) { throw new ErpError(503, /Falta la tabla|\(400\)|\(404\)/.test(e.message) ? SQL_HINT : e.message); }
}

/** Reads and stores one document; recomputes the month figures. Returns the stored summary. */
export async function uploadDocument(db, ctx, { entityId, periodId, kind, files }, by) {
  const entity = ctx.entities.find((e) => e.id === entityId);
  if (!entity || !DOC_ENTITIES.includes(entityId)) throw new ErpError(400, "Solo se suben documentos de las entidades sin API (Xeles).");
  const def = DOC_KINDS.find((k) => k.id === kind);
  if (!def) throw new ErpError(400, "Tipo de documento inválido.");
  if (!def.allMonths && !/^\d{4}-(0[1-9]|1[0-2])$/.test(periodId || "")) throw new ErpError(400, "Mes inválido.");
  if (!Array.isArray(files) || !files.length || files.length > (def.multi ? 2 : 1)) throw new ErpError(400, def.multi ? "Sube el estado de posición financiera y, si quieres, el estado de resultados (máximo 2 archivos)." : "Sube un archivo.");
  const read = [];
  for (const f of files) read.push(await readFile(f));

  // Posición financiera: one file with every month; each month is stored as its own document.
  if (def.allMonths) {
    let months;
    try { months = positionMonths(ctx, entity, read, by); }
    catch (e) { if (e instanceof ErpError) throw e; throw new ErpError(400, `No se pudo leer el archivo: ${e.message}`); }
    const file = read.map((f) => f.name).join(" + ");
    const now = new Date().toISOString();
    const result = [];
    for (const m of months) {
      const summary = { ...figuresSummary(m.imp, m.r), withPl: m.withPl };
      await saveDocument(db, { entity_id: entityId, period_id: m.periodId, kind, file, summary, data: { import: m.imp }, uploaded_by: by, uploaded_at: now });
      result.push({ periodId: m.periodId, summary, figuresFrom: await recomputeFigures(db, ctx, entity, m.periodId, by) });
    }
    return { entityId, kind, file, months: result, skipped: months.skipped || [] };
  }

  let summary, data;
  try {
    if (def.figures) {
      const { imp, r } = importOf(ctx, entity, periodId, kind, read, by);
      summary = figuresSummary(imp, r);
      data = { import: imp };
      if (kind === "auxiliar") {
        const aux = parseAuxiliar(read[0].sheets);
        data.movements = aux.accounts.filter((a) => a.movements.length || Math.abs(a.opening) > 0.005);
        const inMonth = aux.accounts.flatMap((a) => a.movements).filter((m) => m.date.slice(0, 7) === periodId);
        summary.movements = aux.count;
        summary.movementsInMonth = inMonth.length;
        summary.from = aux.meta?.from || null;
      }
    } else {
      const parsed = parseEntries(read[0].sheets);
      summary = { ...summarizeEntries(parsed.entries, periodId), meta: parsed.meta };
      data = { entries: parsed.entries };
    }
  } catch (e) {
    if (e instanceof ErpError) throw e;
    throw new ErpError(400, `No se pudo leer el archivo: ${e.message}`);
  }

  const row = {
    entity_id: entityId, period_id: periodId, kind,
    file: read.map((f) => f.name).join(" + "), summary, data,
    uploaded_by: by, uploaded_at: new Date().toISOString(),
  };
  await saveDocument(db, row);
  const figures = await recomputeFigures(db, ctx, entity, periodId, by);
  return { entityId, periodId, kind, file: row.file, summary, figuresFrom: figures };
}

/** Month figures from the documents (balanza › auxiliar › posición) → cashflow_erp_months, source "upload". */
export async function recomputeFigures(db, ctx, entity, periodId, by) {
  const docs = await db.select("cashflow_erp_documents", { select: "kind,file,data", entity_id: `eq.${entity.id}`, period_id: `eq.${periodId}`, kind: `in.(${FIGURES_ORDER.join(",")})` });
  const doc = FIGURES_ORDER.map((k) => docs.find((d) => d.kind === k)).find((d) => d?.data?.import);
  const filter = { entity_id: `eq.${entity.id}`, period_id: `eq.${periodId}`, source: "eq.upload" };
  if (!doc) { await db.remove("cashflow_erp_months", filter); return null; }
  const r = rowFromImport(doc.data.import, ctx.mapsBy[entity.id] || {}, { entity, entities: ctx.entities, periodId });
  const row = {
    entity_id: entity.id, period_id: periodId, source: "upload", status: "erp", currency: entity.currency,
    ...r, detail: { ...r.detail, document: doc.kind, provider: "Archivo CONTPAQi" },
    synced_at: new Date().toISOString(), synced_by: by,
  };
  try { await db.upsert("cashflow_erp_months", [row], "entity_id,period_id,source"); }
  catch (e) { throw new ErpError(503, /\(400\)/.test(e.message) ? SQL_HINT : e.message); }
  return doc.kind;
}

export async function deleteDocument(db, ctx, { entityId, periodId, kind }, by) {
  const entity = ctx.entities.find((e) => e.id === entityId);
  if (!entity || !DOC_ENTITIES.includes(entityId) || !DOC_KINDS.some((k) => k.id === kind) || !/^\d{4}-\d{2}$/.test(periodId || "")) throw new ErpError(400, "Documento inválido.");
  await db.remove("cashflow_erp_documents", { entity_id: `eq.${entityId}`, period_id: `eq.${periodId}`, kind: `eq.${kind}` });
  const figures = await recomputeFigures(db, ctx, entity, periodId, by);
  return { deleted: true, figuresFrom: figures };
}
