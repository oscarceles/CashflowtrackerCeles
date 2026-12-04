// Outflow Schedule 2027 from the annual budget workbook (Celes_Budget_2027.xlsx): a "Summary" sheet and one sheet per
// budget area ("1 Sales and Marketing", "2 Implementation", … "6 Admin"), each with a header row "USD" + 12 month
// columns and its lines down to the "TOTAL …" row (cloud drivers and notes below it are ignored).
// Each budget area goes to an Outflow Schedule area; within Sales and Marketing the marketing lines go to Growth.
// Pure functions: the workbook is read with src/sheetReader.js.

const norm = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();

/** Outflow Schedule area of a budget line: { sheet area, line label } → area key (null when the area does not exist). */
export function areaOfBudgetLine(sheetArea, label, areas) {
  const has = (name) => areas.find((a) => norm(a) === name) || null;
  const s = norm(sheetArea);
  if (/sales|marketing|ventas/.test(s)) return /^marketing\b/.test(norm(label)) ? has("growth") || has("sales") : has("sales");
  if (/implementa/.test(s)) return has("implementation");
  if (/customer success|^cs$|exito/.test(s)) return has("cs");
  if (/product/.test(s)) return has("product");
  if (/data|datos/.test(s)) return has("data");
  if (/admin|people|g&a/.test(s)) return has("people");
  return null;
}

const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const monthsOf = (row, start) => row.slice(start, start + 12);

/** Header row ("USD" + 12 month columns): index and first month column. */
function header(rows) {
  for (let i = 0; i < Math.min(rows.length, 15); i++) {
    const j = rows[i].findIndex((c) => norm(c) === "usd");
    if (j >= 0 && monthsOf(rows[i], j + 1).filter((c) => isNum(c) || /\w/.test(String(c ?? ""))).length === 12) return { index: i, start: j + 1 };
  }
  return null;
}

/**
 * Budget lines per area and the Outflow Schedule 2027 table.
 * sheets: [{ name, rows }]; areas: Outflow Schedule area keys.
 * Returns { table: { area: [12] }, lines: [{ sheet, label, area, values }], sheetTotals, budgetTotal, total, unmapped }.
 */
export function readBudget2027(sheets, areas) {
  const lines = [];
  const sheetTotals = {};
  const unmapped = [];
  let budgetTotal = null;
  for (const sheet of sheets) {
    const rows = sheet.rows || [];
    const h = header(rows);
    if (!h) continue;
    if (/summary|resumen/.test(norm(sheet.name))) {
      const t = rows.find((r) => /^total budget|^total presupuesto/.test(norm(r[0])));
      if (t) budgetTotal = monthsOf(t, h.start).reduce((s, v) => s + (Number(v) || 0), 0);
      continue;
    }
    const areaName = String(sheet.name).replace(/^\s*\d+\s*/, "").trim();
    for (const r of rows.slice(h.index + 1)) {
      const label = String(r[0] ?? "").trim();
      const values = monthsOf(r, h.start);
      // "TOTAL SALES AND MARKETING" (capitals) closes the area; "Total Mexico" is a territory subtotal.
      if (/^total\b/i.test(label)) {
        if (label === label.toUpperCase()) { sheetTotals[areaName] = values.reduce((s, v) => s + (Number(v) || 0), 0); break; }
        continue;
      }
      if (!label || !values.some(isNum) || values.some((v) => v !== "" && v != null && !isNum(v))) continue;
      const area = areaOfBudgetLine(areaName, label, areas);
      if (!area) { unmapped.push(`${areaName}: ${label}`); continue; }
      lines.push({ sheet: areaName, label, area, values: values.map((v) => Number(v) || 0) });
    }
  }
  if (!lines.length) throw new Error("No se encontraron hojas de presupuesto por área (encabezado «USD» con 12 meses).");
  const table = Object.fromEntries(areas.map((a) => [a, Array(12).fill(0)]));
  for (const l of lines) l.values.forEach((v, i) => { table[l.area][i] += v; });
  for (const a of areas) table[a] = table[a].map((v) => Math.round(v));
  const total = lines.reduce((s, l) => s + l.values.reduce((x, v) => x + v, 0), 0);
  // Each area sheet must add up to its TOTAL row (otherwise a line was missed or read twice).
  const mismatched = Object.entries(sheetTotals).filter(([name, t]) => Math.abs(t - lines.filter((l) => l.sheet === name).reduce((s, l) => s + l.values.reduce((x, v) => x + v, 0), 0)) > 1);
  if (mismatched.length) throw new Error(`Las líneas de ${mismatched.map(([n]) => n).join(", ")} no suman su total: revisa el archivo.`);
  return { table, lines, sheetTotals, budgetTotal, total, unmapped };
}
