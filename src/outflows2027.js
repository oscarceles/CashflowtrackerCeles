// Outflow Schedule 2027 from People payroll: each area = payroll of the chosen month (November 2026 by default)
// + the rest of its 2026 outflows (2026 outflows − 2026 payroll of the area, monthly average) increased by the
// escalation, plus the semester bonus (prima) in June and December: the base salary of each person in that payroll
// (People rule: base × days / 180, a full semester for everyone already on the payroll), without people who left.
// Pure functions; the payroll lines are read in the browser (People read access needed).

const norm = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9&]/g, "");

// Payroll areas named differently from the Outflow Schedule areas.
const ALIASES = { implementacion: "implementation", pa: "people", "p&a": "people", peopleadmin: "people", admin: "people" };

/** Outflow area of a payroll area: same name (ignoring accents/case), a known alias, else "People" (or the first area). */
export function outflowAreaOf(payrollArea, areas) {
  const key = norm(payrollArea);
  const target = ALIASES[key] || key;
  return areas.find((a) => norm(a) === target) || areas.find((a) => norm(a) === "people") || areas[0];
}

/**
 * lines: payroll lines { period_id, area, total, base_salary, exit_type } of 2026; outflows: 2026 Outflow Schedule { area: [12] }.
 * Returns { table: { area: [12] }, detail: { area: { payroll, prima, payroll2026, outflow2026, rest, restMonthly, clipped } } }.
 */
export const PRIMA_MONTHS = [5, 11]; // June and December

export function buildOutflows2027({ lines, outflows, payrollPeriod = "2026-11", growth = 0.1, year = "2026", includePrima = true }) {
  const areas = Object.keys(outflows);
  const detail = Object.fromEntries(areas.map((a) => [a, { payroll: 0, prima: 0, payroll2026: 0, outflow2026: (outflows[a] || []).reduce((s, v) => s + (Number(v) || 0), 0) }]));
  for (const l of lines) {
    if (!String(l.period_id).startsWith(year)) continue;
    const a = outflowAreaOf(l.area, areas);
    const total = Number(l.total) || 0;
    detail[a].payroll2026 += total;
    if (l.period_id === payrollPeriod) {
      detail[a].payroll += total;
      if (includePrima && !l.exit_type) detail[a].prima += Number(l.base_salary) || 0;
    }
  }
  const table = {};
  for (const a of areas) {
    const d = detail[a];
    d.rest = d.outflow2026 - d.payroll2026;
    d.clipped = d.rest < 0;
    d.restMonthly = Math.max(0, d.rest) / 12 * (1 + growth);
    d.prima = Math.round(d.prima);
    table[a] = Array.from({ length: 12 }, (_, mi) => Math.round(d.payroll + d.restMonthly + (PRIMA_MONTHS.includes(mi) ? d.prima : 0)));
  }
  return { table, detail };
}
