// Accounting documents of the entities without an ERP API (Xeles, CONTPAQi), uploaded month by month in
// Board → Financials → «Documentos Xeles» (src/ErpDocuments.jsx); balanza › auxiliar › posición feed Cashflow.
// Pure functions, no I/O: the Netlify function cashflow-erp-documents.mjs reads
// the files with them and stores the result in public.cashflow_erp_documents; the browser shows it.
//
// Kinds:
//   balanza   Balanza de comprobación            → month figures (same importer and account maps as Financials)
//   auxiliar  Auxiliar del libro mayor / cuentas  → month figures + movements per account
//   posicion  Estado de posición financiera (+ estado de resultados, optional) → month figures
//   diario    Libro diario                        → journal entries (pólizas) with their lines
//   polizas   Reporte de pólizas                  → journal entries with their lines
// Month figures: balanza › auxiliar › posición (the first one loaded for the month).

import { compact, findDates, isCode, isNumericCell, lastDayOf, norm, readMeta, toNum } from "./erpImport.js";

export const DOC_KINDS = [
  { id: "balanza", label: "Balanza", long: "Balanza de comprobación", figures: true },
  { id: "auxiliar", label: "Auxiliar", long: "Auxiliar de cuentas (movimientos)", figures: true },
  { id: "posicion", label: "Posición financiera", long: "Estado de posición financiera (y de resultados)", figures: true, multi: true },
  { id: "diario", label: "Diario", long: "Libro diario", figures: false },
  { id: "polizas", label: "Pólizas", long: "Reporte de pólizas", figures: false },
];
export const FIGURES_ORDER = ["balanza", "auxiliar", "posicion"];
export const DOC_ENTITIES = ["xeles-mexico"];

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** ISO date of a cell: a date text ("01/Oct/2026", "2026-10-01") or an Excel serial number. */
export function cellDate(v) {
  if (typeof v === "number") {
    if (v < 30000 || v > 80000 || !Number.isInteger(Math.round(v * 1000) / 1000)) return null;
    const d = new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86400000);
    return d.toISOString().slice(0, 10);
  }
  const s = String(v ?? "").trim();
  if (!s || s.length > 24) return null;
  const found = findDates(s);
  return found.length === 1 && found[0].index <= 1 ? found[0].date : null;
}

const TYPE_WORDS = [["Ingresos", /^(ingresos?|ig|i)$/], ["Egresos", /^(egresos?|eg|e)$/], ["Diario", /^(diario|dr|d)$/], ["Orden", /^(orden|or)$/]];
export function normType(v) {
  const t = norm(v).replace(/[^a-z]/g, "");
  for (const [label, re] of TYPE_WORDS) if (re.test(t)) return label;
  return v ? String(v).trim() : "";
}
const isTypeWord = (v) => typeof v === "string" && TYPE_WORDS.some(([, re]) => re.test(norm(v).replace(/[^a-z]/g, "")));

/** Account codes of a chart ("102-01-001", "1105.05", "110505"): digits with separators, or 4+ digits. */
const isAccount = (v) => {
  if (typeof v === "number") return Number.isInteger(v) && v >= 1000;
  const s = String(v ?? "").trim();
  return /^\d{2,}([-.\s]\d+)+$/.test(s) || /^\d{4,}$/.test(s);
};
// A total row has a "Total…"/"Suma…" label and no date or account (a concept such as "TOTAL PLAY" sits on a dated line).
const isTotalRow = (row) => row.some((c) => typeof c === "string" && /^(total|suma)/.test(compact(c))) && !row.some((c) => cellDate(c) || isAccount(c));

const COLS = [
  ["date", /^fecha|^date/],
  ["type", /^tipo|^type/],
  ["number", /^(numero|num|no|folio|poliza|polizano|nopoliza|number)$/],
  ["account", /^(cuenta|cta|codigo|codigocuenta|nocuenta|numerocuenta|account|accountno)$/],
  ["name", /^(nombre|nombrecuenta|nombredelacuenta|descripciondelacuenta|accountname|name)$/],
  ["concept", /concepto|descripcion|detalle|memo|glosa/],
  ["ref", /^ref|referencia/],
  ["debit", /cargo|debe$|debito|^debit/],
  ["credit", /abono|haber|credito|^credit/],
  ["balance", /^saldo$|^balance$/],
];
const classify = (cell) => { const t = compact(cell); if (!t) return null; for (const [k, re] of COLS) if (re.test(t)) return k; return null; };

/** Column positions from the header rows (CONTPAQi puts the entry header and the line header on separate rows). */
function findColumns(rows) {
  const headers = [];
  for (let i = 0; i < Math.min(rows.length, 60); i++) {
    const kinds = rows[i].map(classify);
    const n = kinds.filter(Boolean).length;
    if (n >= 3 && (kinds.includes("debit") || kinds.includes("credit") || (kinds.includes("date") && kinds.includes("type")))) headers.push({ index: i, kinds });
    if (headers.length && i > headers[headers.length - 1].index + 3) break;
  }
  const cols = {};
  for (const h of headers) h.kinds.forEach((k, j) => { if (k && cols[k] == null) cols[k] = j; });
  return { cols, start: headers.length ? headers[headers.length - 1].index + 1 : 0 };
}

const textCells = (row) => row.map((c, j) => ({ c, j })).filter(({ c }) => typeof c === "string" && c.trim() && !isNumericCell(c));
const amountAt = (row, j) => (j == null ? 0 : isNumericCell(row[j]) ? toNum(row[j]) : 0);

/** Debit/credit columns when the header does not name them: the two right-most numeric columns of the lines. */
function guessAmountCols(rows, start, acctCol) {
  const freq = {};
  for (const r of rows.slice(start, start + 400)) {
    if (acctCol == null || !isAccount(r[acctCol])) continue;
    r.forEach((c, j) => { if (j !== acctCol && typeof c === "number") freq[j] = (freq[j] || 0) + 1; });
  }
  const top = Object.entries(freq).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([j]) => +j).sort((a, b) => a - b);
  return top.length === 2 ? { debit: top[0], credit: top[1] } : {};
}

/**
 * Journal entries (pólizas) of a Diario or Pólizas report. Works with the grouped layout (entry header row with
 * date, type, number and concept, then its lines with account, cargos and abonos, and a total row) and with flat
 * exports (one row per line carrying date, type and number).
 */
export function parseEntries(sheets) {
  let best = null;
  for (const sheet of sheets) {
    const rows = (sheet.rows || []).map((r) => r.map((c) => (typeof c === "string" ? c.replace(/\s+/g, " ").trim() : c)));
    if (!rows.length) continue;
    const { cols, start } = findColumns(rows);
    let acctCol = cols.account;
    if (acctCol == null) {
      const counts = {};
      for (const r of rows.slice(start, start + 400)) r.forEach((c, j) => { if (isAccount(c)) counts[j] = (counts[j] || 0) + 1; });
      const top = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
      acctCol = top ? +top[0] : null;
    }
    if (cols.debit == null || cols.credit == null) Object.assign(cols, guessAmountCols(rows, start, acctCol));
    const entries = [];
    const byKey = new Map();
    let current = null;
    let totals = 0;
    for (const row of rows.slice(start)) {
      if (!row.some((c) => c !== "" && c != null)) continue;
      if (isTotalRow(row)) { totals++; continue; }
      const acct = acctCol != null && isAccount(row[acctCol]) ? String(row[acctCol]).trim() : null;
      const dateHere = cols.date != null ? cellDate(row[cols.date]) : null;
      if (acct) {
        let entry = current;
        if (dateHere) {
          const type = normType(row[cols.type]);
          const number = cols.number != null ? String(row[cols.number] ?? "").trim() : "";
          const key = `${dateHere}|${type}|${number}`;
          entry = byKey.get(key);
          if (!entry) { entry = { date: dateHere, type, number, concept: cols.concept != null ? String(row[cols.concept] ?? "").trim() : "", lines: [] }; byKey.set(key, entry); entries.push(entry); }
        }
        if (!entry) { entry = { date: null, type: "", number: "", concept: "", lines: [] }; entries.push(entry); current = entry; }
        const others = textCells(row).filter(({ j }) => j !== acctCol && j !== cols.type && j !== cols.date);
        const nameCell = cols.name != null ? row[cols.name] : others[0]?.c;
        const conceptCell = cols.concept != null && cols.concept !== cols.name ? row[cols.concept] : others.find(({ c }) => c !== nameCell)?.c;
        entry.lines.push({
          account: acct, name: String(nameCell ?? "").trim(), concept: String(conceptCell ?? "").trim(),
          ref: cols.ref != null ? String(row[cols.ref] ?? "").trim() : "",
          debit: r2(amountAt(row, cols.debit)), credit: r2(amountAt(row, cols.credit)),
        });
        continue;
      }
      // Entry header: a date, then the type, the number and the concept.
      const firstCells = row.map((c, j) => ({ c, j })).filter(({ c }) => c !== "" && c != null);
      const dateCell = firstCells.slice(0, 3).find(({ c }) => cellDate(c));
      if (!dateCell) continue;
      const after = firstCells.filter(({ j }) => j > dateCell.j);
      const typeCell = after.find(({ c }) => isTypeWord(c)) || after.find(({ c }) => typeof c === "string" && !isNumericCell(c) && c.length <= 12);
      const numberCell = after.find(({ c, j }) => j > (typeCell?.j ?? dateCell.j) && (typeof c === "number" || /^\d+$/.test(String(c))));
      const concept = after.filter(({ j, c }) => j !== typeCell?.j && j !== numberCell?.j && typeof c === "string" && !isNumericCell(c)).map(({ c }) => c).sort((a, b) => b.length - a.length)[0] || "";
      current = { date: cellDate(dateCell.c), type: normType(typeCell?.c), number: numberCell ? String(numberCell.c) : "", concept, lines: [] };
      entries.push(current);
    }
    const withLines = entries.filter((e) => e.lines.length);
    if (!best || withLines.length > best.entries.length) best = { sheet: sheet.name, entries: withLines, meta: readMeta(rows), totals, rows: rows.length };
  }
  if (!best || !best.entries.length) throw new Error("No se encontraron pólizas con movimientos (cuenta, cargos y abonos). Revisa que el archivo sea el reporte de pólizas o el libro diario exportado a Excel.");
  for (const e of best.entries) { e.debit = r2(e.lines.reduce((s, l) => s + l.debit, 0)); e.credit = r2(e.lines.reduce((s, l) => s + l.credit, 0)); }
  return best;
}

/** Movements per account of an Auxiliar de cuentas / Libro mayor (CONTPAQi): account rows with "Saldo inicial", then dated lines. */
export function parseAuxiliar(sheets) {
  let best = null;
  for (const sheet of sheets) {
    const rows = (sheet.rows || []).map((r) => r.map((c) => (typeof c === "string" ? c.replace(/\s+/g, " ").trim() : c)));
    const { cols, start } = findColumns(rows);
    const accounts = [];
    const stack = [];
    for (const row of rows.slice(start)) {
      if (!row.some((c) => c !== "" && c != null)) continue;
      if (isTotalRow(row)) { stack.pop(); continue; }
      if (isCode(row[0]) && row.some((c) => typeof c === "string" && /saldo\s*(inicial|anterior)/i.test(c))) {
        const nums = row.slice(2).filter(isNumericCell).map(toNum);
        const acc = { account: String(row[0]).trim(), name: String(row[1] || "").trim(), opening: r2(nums.length ? nums[nums.length - 1] : 0), movements: [] };
        accounts.push(acc); stack.push(acc);
        continue;
      }
      const date = cellDate(row[cols.date ?? 0]);
      const acc = stack[stack.length - 1];
      if (!date || !acc) continue;
      acc.movements.push({
        date, type: normType(row[cols.type ?? 1]), number: String(row[cols.number ?? 2] ?? "").trim(),
        concept: String(row[cols.concept ?? 3] ?? "").trim(), ref: cols.ref != null ? String(row[cols.ref] ?? "").trim() : "",
        debit: r2(amountAt(row, cols.debit)), credit: r2(amountAt(row, cols.credit)),
        balance: cols.balance != null && isNumericCell(row[cols.balance]) ? r2(toNum(row[cols.balance])) : null,
      });
    }
    const n = accounts.reduce((s, a) => s + a.movements.length, 0);
    if (!best || n > best.count) best = { sheet: sheet.name, accounts, count: n, meta: readMeta(rows) };
  }
  if (!best || !best.accounts.length) throw new Error("No se encontraron cuentas con «Saldo inicial»: revisa que el archivo sea el auxiliar de cuentas exportado a Excel.");
  for (const a of best.accounts) {
    a.debit = r2(a.movements.reduce((s, m) => s + m.debit, 0));
    a.credit = r2(a.movements.reduce((s, m) => s + m.credit, 0));
    a.closing = r2(a.opening + a.debit - a.credit);
  }
  return best;
}

/** Entries of the month and checks (balanced entries, totals, by type). */
export function summarizeEntries(entries, periodId) {
  const inMonth = entries.filter((e) => !e.date || e.date.slice(0, 7) === periodId);
  const unbalanced = inMonth.filter((e) => Math.abs(e.debit - e.credit) > 0.01);
  const byType = {};
  for (const e of inMonth) byType[e.type || "Sin tipo"] = (byType[e.type || "Sin tipo"] || 0) + 1;
  const dates = entries.map((e) => e.date).filter(Boolean).sort();
  return {
    entries: inMonth.length, lines: inMonth.reduce((s, e) => s + e.lines.length, 0), byType,
    debit: r2(inMonth.reduce((s, e) => s + e.debit, 0)), credit: r2(inMonth.reduce((s, e) => s + e.credit, 0)),
    unbalanced: unbalanced.length, outsideMonth: entries.length - inMonth.length,
    from: dates[0] || null, to: dates[dates.length - 1] || null,
  };
}

/** Checks that a statement or trial balance is at the month end selected (when the header carries its date). */
export function checkPeriod(meta, periodId) {
  if (!meta?.to) return null;
  return meta.to === lastDayOf(periodId) ? null : `El archivo es al ${meta.to} y el mes elegido cierra el ${lastDayOf(periodId)}.`;
}

/** Totals of the leaf accounts of a stored import (balanza / auxiliar). */
export function importTotals(imp) {
  const leaves = (imp?.accounts || []).filter((a) => a.leaf);
  return { accounts: imp?.accounts?.length || 0, leaves: leaves.length, debit: r2(leaves.reduce((s, a) => s + (a.debit || 0), 0)), credit: r2(leaves.reduce((s, a) => s + (a.credit || 0), 0)) };
}
