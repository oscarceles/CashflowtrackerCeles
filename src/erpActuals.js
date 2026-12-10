// Cashflow ← accounting actuals (QuickBooks Online for Celes US, Siigo Nube for Biai, Board → Financials for every
// entity, including Xeles, whose CONTPAQi has no API). Pure functions, no I/O: the server-side sync
// (netlify/lib/cashflowSync.mjs) builds the stored rows with them and the Cashflow (src/App.jsx) reads those rows
// back into monthly actuals (bank balances, accounting revenue and outflows) and invoice collections.
//
// Stored rows (public.cashflow_erp_months), local currency, one per entity, month and source:
//   bs  balance sheet at month end as presented (cash, intangibles, fixed_assets…)
//   pl  { ytd, ic_ytd } P&L accumulated in the year (costs positive) and its intercompany part, or
//       { month, ic_month } when the source only has the month; prev_ytd when Financials carries it.
// entity_id "group" + source "financials" holds the consolidated USD history imported into Financials
// (Jan 2025 – May 2026): pl.month already eliminated and bs.cash when the Excel had a balance sheet.

import { PL_LINES, prevPeriodId } from "./consolidationEngine.js";
import { applyMapping } from "./erpImport.js";

/** Entities whose books feed the Cashflow (the included entities of consolidation_entities). */
export const ERP_ENTITIES = [
  { id: "celes-us", short: "Celes US", name: "Celes Technologies, Inc.", currency: "USD", provider: "qbo", label: "QuickBooks Online" },
  { id: "biai-colombia", short: "Biai", name: "Biai Technologies S.A.S.", currency: "COP", provider: "siigo", label: "Siigo Nube" },
  { id: "xeles-mexico", short: "Xeles", name: "Xeles S.A. de C.V.", currency: "MXN", provider: null, label: "Financials (CONTPAQi)" },
  { id: "celes-chile", short: "Celes Chile", name: "Celes SPA", currency: "CLP", provider: null, label: "Financials (archivos)" },
];

const norm = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const r2 = (n) => Math.round(n * 100) / 100;
const zeroPl = () => Object.fromEntries(PL_LINES.map((l) => [l.key, 0]));
const roundObj = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, r2(v)]));
const hasKeys = (o) => o && typeof o === "object" && Object.keys(o).length > 0;

/** Entity of a client's "Razón social Celes" in the Cashflow master. */
export function entityOfRazon(razon) {
  const n = norm(razon);
  if (n.includes("biai")) return "biai-colombia";
  if (n.includes("xeles")) return "xeles-mexico";
  if (n.includes("celes") && /\bspa\b|chile/.test(n)) return "celes-chile";
  if (n.includes("celes")) return "celes-us";
  return null;
}

/** Comparable invoice number: letter and digit groups, without leading zeros ("MC-0042" = "MC0042" = "mc 42"). */
export function numberKey(value) {
  const parts = String(value ?? "").toUpperCase().match(/[A-Z]+|\d+/g);
  return parts ? parts.map((p) => (/^\d+$/.test(p) ? String(Number(p)) : p)).join("-") : "";
}

/* ======================= server side: rows to store ======================= */

/** Month figures (local currency) of an import with the entity's saved account maps: balance sheet, P&L and its intercompany part. */
export function rowFromImport(imp, maps, { entity, entities, periodId }) {
  const res = applyMapping(imp, maps || {}, { entity, entities, periodYear: +periodId.slice(0, 4) });
  const ic = zeroPl();
  for (const row of res.rows) if (row.ic && row.line && row.line in ic && row.amount != null) ic[row.line] += row.amount;
  const statement = imp.format === "statement";
  const hasBs = !statement || imp.kind !== "pl";
  const hasPl = !statement || imp.kind !== "bs";
  const monthBasis = imp.basis === "month" && !periodId.endsWith("-01");
  return {
    bs: hasBs ? res.bs : null,
    pl: hasPl ? (monthBasis ? { month: res.pl, ic_month: roundObj(ic) } : { ytd: res.pl, ic_ytd: roundObj(ic) }) : null,
    detail: {
      file: imp.file || null, company: imp.meta?.company || null, from: imp.meta?.from || null, to: imp.meta?.to || null,
      basis: imp.basis, chart: imp.chart, trial_difference: res.trialDifference,
      unmapped: res.rows.filter((r) => !r.line).length,
    },
  };
}

/** Month figures of an entity as loaded in Financials (values of consolidation_entries). */
export function rowFromEntry(values, maps, { entity, entities, periodId }) {
  let icYtd = null, icMonth = null, detail = { file: values.import?.file || "Carga manual en Financials" };
  if (values.import?.accounts?.length) {
    const r = rowFromImport(values.import, maps, { entity, entities, periodId });
    icYtd = r.pl?.ic_ytd || null;
    icMonth = r.pl?.ic_month || null;
    detail = r.detail;
  }
  const pl = hasKeys(values.pl_ytd)
    ? { ytd: values.pl_ytd, ...(icYtd ? { ic_ytd: icYtd } : {}), ...(icMonth ? { ic_month: icMonth } : {}), ...(hasKeys(values.pl_prev_ytd) ? { prev_ytd: values.pl_prev_ytd } : {}) }
    : null;
  return { bs: hasKeys(values.bs) ? values.bs : null, pl, detail };
}

/** Consolidated USD history row (Financials "history" entries): P&L of the month with costs positive, and cash when present. */
export function rowFromHistory(values) {
  const pl = values.pl || {};
  const month = {};
  for (const l of PL_LINES) month[l.key] = l.signed ? num(pl[l.key]) : Math.abs(num(pl[l.key]));
  return {
    bs: values.bs && values.bs.cash != null ? { cash: num(values.bs.cash), intangibles: num(values.bs.intangibles), fixed_assets: num(values.bs.fixed_assets) } : null,
    pl: hasKeys(pl) ? { month } : null,
    detail: { file: "Histórico consolidado importado en Financials (USD)", by_entity: values.ni_by_entity || null },
  };
}

const latestDate = (list) => list.reduce((m, d) => (d && (!m || d > m) ? d : m), null);

/** Invoices of Siigo with their collections from the cash receipts (recibos de caja) that settle them. */
export function invoiceRowsFromSiigo(invoices, vouchers, entityId) {
  const paidBy = new Map();
  for (const v of vouchers || []) {
    for (const item of v.items || []) {
      if (!item.due?.prefix || item.due.consecutive == null) continue;
      const key = numberKey(`${item.due.prefix}-${item.due.consecutive}`);
      if (!paidBy.has(key)) paidBy.set(key, []);
      paidBy.get(key).push({ date: v.date, amount: num(item.value), ref: v.name || null, method: v.payment?.name || null });
    }
  }
  return (invoices || []).map((inv) => {
    const key = numberKey(inv.name || `${inv.prefix}-${inv.number}`);
    const payments = paidBy.get(key) || [];
    const balance = num(inv.balance);
    return {
      entity_id: entityId, erp_id: String(inv.id), source: "siigo",
      number: inv.name || null, number_key: key,
      customer: inv.customer?.identification || null,
      issue_date: inv.date || null, due_date: inv.payments?.[0]?.due_date || null,
      currency: inv.currency?.code || "COP", total: num(inv.total), balance,
      payments, paid_date: Math.abs(balance) < 0.005 ? latestDate(payments.map((p) => p.date)) : null,
    };
  });
}

/** Invoices of QuickBooks with their collections from the customer payments linked to them. */
export function invoiceRowsFromQbo(invoices, payments, entityId) {
  const paidBy = new Map();
  for (const p of payments || []) {
    for (const line of p.Line || []) {
      for (const link of line.LinkedTxn || []) {
        if (link.TxnType !== "Invoice") continue;
        if (!paidBy.has(link.TxnId)) paidBy.set(link.TxnId, []);
        paidBy.get(link.TxnId).push({ date: p.TxnDate, amount: num(line.Amount), ref: p.PaymentRefNum || null, method: p.DepositToAccountRef?.name || p.PaymentMethodRef?.name || null });
      }
    }
  }
  return (invoices || []).map((inv) => {
    const list = paidBy.get(inv.Id) || [];
    const balance = num(inv.Balance);
    return {
      entity_id: entityId, erp_id: String(inv.Id), source: "qbo",
      number: inv.DocNumber || null, number_key: numberKey(inv.DocNumber),
      customer: inv.CustomerRef?.name || null,
      issue_date: inv.TxnDate || null, due_date: inv.DueDate || null,
      currency: inv.CurrencyRef?.value || "USD", total: num(inv.TotalAmt), balance,
      payments: list, paid_date: Math.abs(balance) < 0.005 ? latestDate(list.map((p) => p.date)) : null,
    };
  });
}

/* ======================= browser side: actuals for the model ======================= */

const RANK = { closed: 3, erp: 2, draft: 1 };
const rankOf = (row) => (row.source === "financials" ? (row.status === "closed" ? RANK.closed : RANK.draft) : RANK.erp);
export const SOURCE_LABELS = { qbo: "QuickBooks", siigo: "Siigo", financials: "Financials", upload: "Archivo CONTPAQi" };
const monthEnd = (mk) => { const [y, m] = mk.split("-").map(Number); return `${mk}-${String(new Date(y, m, 0).getDate()).padStart(2, "0")}`; };

/**
 * Monthly actuals in USD from the stored rows.
 * Per entity and month the row used is: Financials closed month > ERP (QuickBooks/Siigo, or a CONTPAQi file uploaded in
 * Contabilidad, source "upload") > Financials draft.
 * Returns { months: { [mk]: group month }, entityMonth(eid, mk), rate(mk, currency, type) }.
 */
export function buildActuals({ rows = [], fx = [] } = {}) {
  const byKey = new Map();
  for (const row of rows) {
    const key = `${row.entity_id}|${row.period_id}`;
    const current = byKey.get(key);
    if (!current || rankOf(row) > rankOf(current)) byKey.set(key, row);
  }
  const rowOf = (eid, mk) => byKey.get(`${eid}|${mk}`) || null;

  const fxBy = new Map(fx.map((f) => [`${f.period_id}|${f.currency}`, f]));
  const fxPeriods = [...new Set(fx.map((f) => f.period_id))].sort();
  /** Local currency per USD: the month's rate, else the latest earlier month's (provisional). */
  const rate = (mk, currency, type) => {
    if (currency === "USD") return { value: 1, provisional: false };
    const own = fxBy.get(`${mk}|${currency}`);
    if (num(own?.[type]) > 0) return { value: num(own[type]), provisional: false };
    for (let i = fxPeriods.length - 1; i >= 0; i--) {
      const p = fxPeriods[i];
      if (p >= mk) continue;
      const f = fxBy.get(`${p}|${currency}`);
      if (num(f?.[type]) > 0) return { value: num(f[type]), provisional: true, from: p };
    }
    return null;
  };

  const ytdOf = (row) => (row?.pl?.ytd ? row.pl.ytd : null);
  /** P&L of the month in local currency (costs positive) and its intercompany part, or null. */
  const plMonth = (eid, mk, row) => {
    if (!row?.pl) return null;
    if (row.pl.month) return { lines: row.pl.month, ic: row.pl.ic_month || null };
    const ytd = row.pl.ytd;
    let prev = null, prevIc = null;
    if (mk.endsWith("-01")) { prev = zeroPl(); prevIc = zeroPl(); }
    else if (hasKeys(row.pl.prev_ytd)) { prev = row.pl.prev_ytd; prevIc = null; }
    else {
      const p = rowOf(eid, prevPeriodId(mk));
      prev = ytdOf(p);
      prevIc = p?.pl?.ic_ytd || null;
    }
    if (!prev) return null;
    const lines = Object.fromEntries(PL_LINES.map((l) => [l.key, num(ytd[l.key]) - num(prev[l.key])]));
    let ic = null;
    if (row.pl.ic_month) ic = row.pl.ic_month;
    else if (row.pl.ic_ytd && (prevIc || mk.endsWith("-01"))) ic = Object.fromEntries(PL_LINES.map((l) => [l.key, num(row.pl.ic_ytd[l.key]) - num(prevIc?.[l.key])]));
    else if (row.pl.ic_ytd && !Object.values(row.pl.ic_ytd).some((v) => Math.abs(num(v)) > 0.005)) ic = zeroPl();
    return { lines, ic };
  };

  const memo = new Map();
  /** One entity's month: source, local figures and USD conversion (null when nothing is loaded). */
  const entityMonth = (eid, mk) => {
    const key = `${eid}|${mk}`;
    if (memo.has(key)) return memo.get(key);
    const ent = ERP_ENTITIES.find((e) => e.id === eid);
    const row = rowOf(eid, mk);
    let result = null;
    if (row && ent) {
      const notes = [];
      const avg = rate(mk, ent.currency, "avg");
      const close = rate(mk, ent.currency, "close");
      if (ent.currency !== "USD" && (avg?.provisional || close?.provisional)) notes.push(`Tasa ${ent.currency} provisional (de ${avg?.from || close?.from}).`);
      const cashLocal = row.bs && row.bs.cash != null ? num(row.bs.cash) : null;
      const pm = plMonth(eid, mk, row);
      if (row.pl && !pm) notes.push("Falta el mes anterior para obtener el resultado del mes.");
      const icKnown = Boolean(pm?.ic);
      const ic = pm?.ic || zeroPl();
      if (pm && !icKnown) notes.push("Sin detalle intercompañía del mes: se toma completo.");
      const revenueLocal = pm ? num(pm.lines.revenue) - num(ic.revenue) : null;
      const opsLocal = pm ? num(pm.lines.cost_of_sales) - num(ic.cost_of_sales) + num(pm.lines.opex) - num(ic.opex) : null;
      // Capitalized investment of the month: change in net intangibles and fixed assets against the previous month.
      const prevRow = rowOf(eid, prevPeriodId(mk));
      const capexLocal = row.bs && prevRow?.bs ? num(row.bs.intangibles) + num(row.bs.fixed_assets) - num(prevRow.bs.intangibles) - num(prevRow.bs.fixed_assets) : null;
      const usd = (v, r) => (v == null || !r ? null : r2(v / r.value));
      result = {
        eid, mk, source: row.source, status: row.status, syncedAt: row.synced_at, detail: row.detail || {},
        currency: ent.currency, cashLocal, revenueLocal, opsLocal, capexLocal,
        cashUsd: usd(cashLocal, close), revenueUsd: usd(revenueLocal, avg), opsUsd: usd(opsLocal, avg), capexUsd: usd(capexLocal, avg),
        fxAvg: avg?.value || null, fxClose: close?.value || null, fxProvisional: Boolean(avg?.provisional || close?.provisional),
        missingRate: ent.currency !== "USD" && (!avg || !close),
        notes,
      };
    }
    memo.set(key, result);
    return result;
  };

  const groupRow = (mk) => byKey.get(`group|${mk}`) || null;
  /**
   * Group (consolidated) month in USD: from the Financials history when present, else the sum of the entities that
   * have the month loaded (complete = all of ERP_ENTITIES; a partial month, e.g. without Xeles, sums the ones available).
   */
  const groupMonth = (mk) => {
    const entities = Object.fromEntries(ERP_ENTITIES.map((e) => [e.id, entityMonth(e.id, mk)]));
    const list = Object.values(entities);
    const all = list.every(Boolean);
    const loaded = list.filter(Boolean);
    const sum = (key) => (loaded.length && loaded.every((m) => m[key] != null) ? r2(loaded.reduce((s, m) => s + m[key], 0)) : null);
    const h = groupRow(mk);
    if (h) {
      const pl = h.pl?.month;
      const cash = h.bs?.cash != null ? num(h.bs.cash) : sum("cashUsd");
      return {
        mk, source: "history", entities,
        cashUsd: cash, revenueUsd: pl ? r2(num(pl.revenue)) : null,
        opsUsd: pl ? r2(num(pl.cost_of_sales) + num(pl.opex)) : null, capexUsd: null,
        outflowUsd: pl ? r2(num(pl.cost_of_sales) + num(pl.opex)) : null,
        capexIncluded: false, provisional: false, complete: true,
      };
    }
    const cashUsd = sum("cashUsd"), revenueUsd = sum("revenueUsd"), opsUsd = sum("opsUsd"), capexUsd = sum("capexUsd");
    return {
      mk, source: all ? "entities" : loaded.length ? "partial" : null, entities,
      cashUsd, revenueUsd, opsUsd, capexUsd,
      outflowUsd: opsUsd == null ? null : r2(opsUsd + (capexUsd || 0)),
      capexIncluded: capexUsd != null,
      provisional: loaded.some((m) => m.fxProvisional),
      complete: all,
      missing: ERP_ENTITIES.filter((e) => !entities[e.id]).map((e) => e.id),
    };
  };

  const periods = [...new Set(rows.map((r) => r.period_id))].sort();
  const months = Object.fromEntries(periods.map((mk) => [mk, groupMonth(mk)]));
  return { months, entityMonth, rate, rowOf, periods };
}

/**
 * Months whose actuals replace the model: only finished months (month end before today) with the group figure,
 * complete or partial (a partial month uses the entities available; the view flags the missing ones).
 * anchors: bank balance at month end (USD); outflows: accounting outflows of the month (USD), only when they
 * include the capitalized investment (without it they leave out the capitalized payroll and understate the outflows).
 */
export function modelActuals(actuals, today) {
  const anchors = {}, outflows = {}, revenue = {};
  if (!actuals) return { anchors, outflows, revenue };
  for (const [mk, m] of Object.entries(actuals.months)) {
    if (m.revenueUsd != null) revenue[mk] = m.revenueUsd;
    if (monthEnd(mk) >= today) continue;
    if (m.cashUsd != null) anchors[mk] = m.cashUsd;
    if (m.outflowUsd != null && m.capexIncluded) outflows[mk] = m.outflowUsd;
  }
  return { anchors, outflows, revenue };
}

/**
 * Cashflow invoices with the ERP collections applied: an unpaid invoice whose ERP invoice (same entity and number)
 * is fully paid with a receipt/payment date becomes paid on that date (erpPaid). Manual payments are kept.
 */
export function applyErpPayments(invoices, clients, erpInvoices) {
  const entityOfClient = new Map((clients || []).map((c) => [c.name, entityOfRazon(c.razonCeles)]));
  const index = new Map();
  for (const e of erpInvoices || []) if (e.number_key) index.set(`${e.entity_id}|${e.number_key}`, e);
  return invoices.map((v) => {
    const key = numberKey(v.inv);
    const eid = entityOfClient.get(v.client);
    const e = key && eid ? index.get(`${eid}|${key}`) : null;
    if (!e) return v;
    const erp = { source: e.source, number: e.number, total: num(e.total), balance: num(e.balance), currency: e.currency, paidDate: e.paid_date || null, issueDate: e.issue_date || null };
    if (!v.paid && e.paid_date) return { ...v, paid: true, adate: e.paid_date, erpPaid: true, erp };
    return { ...v, erp };
  });
}

/** Review of the collections: invoices paid from the ERP, differences, and ERP invoices not in the Cashflow. */
export function paymentReview(invoices, clients, erpInvoices, { since = "2026-01-01" } = {}) {
  const applied = applyErpPayments(invoices, clients, erpInvoices);
  const entityOfClient = new Map((clients || []).map((c) => [c.name, entityOfRazon(c.razonCeles)]));
  const known = new Set(invoices.filter((v) => numberKey(v.inv)).map((v) => `${entityOfClient.get(v.client)}|${numberKey(v.inv)}`));
  const paidFromErp = applied.filter((v) => v.erpPaid);
  const matched = applied.filter((v) => v.erp);
  const openInErp = applied.filter((v) => v.paid && !v.erpPaid && v.erp && v.erp.balance > 0.005);
  const amountDiff = matched.filter((v) => v.erp.currency === "USD" && Math.abs(v.erp.total - v.amt) > 1);
  const paidNoDate = matched.filter((v) => !v.paid && v.erp.balance <= 0.005 && !v.erp.paidDate);
  const partial = matched.filter((v) => !v.paid && v.erp.balance > 0.005 && v.erp.balance < v.erp.total - 0.005);
  // Invoices to another group entity (e.g. Celes US → Xeles management fees) are intercompany, not customer billing.
  const intercompany = (e) => entityOfRazon(e.customer) != null;
  const notInCashflow = (erpInvoices || []).filter((e) => e.number_key && (e.issue_date || "") >= since && !known.has(`${e.entity_id}|${e.number_key}`) && !intercompany(e));
  const withNumber = invoices.filter((v) => numberKey(v.inv) && ["celes-us", "biai-colombia"].includes(entityOfClient.get(v.client)));
  const unmatched = withNumber.filter((v) => !matched.some((m) => m.id === v.id));
  return { applied, paidFromErp, matched, openInErp, amountDiff, paidNoDate, partial, notInCashflow, unmatched };
}
