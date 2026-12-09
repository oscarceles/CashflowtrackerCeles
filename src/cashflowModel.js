// Cashflow model engine (pure, no React): shared by src/App.jsx and the assistant Netlify function.
import { applyErpPayments, modelActuals } from "./erpActuals.js";

/* ============================= DATE HELPERS ============================= */
export const P = (s) => { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d); };
export const iso = (dt) => `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
export const addDays = (s, n) => { const d = P(s); d.setDate(d.getDate() + n); return iso(d); };
export const addMonths = (s, n) => {
  const d = P(s); const day = d.getDate();
  d.setDate(1); d.setMonth(d.getMonth() + n);
  const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  d.setDate(Math.min(day, last)); return iso(d);
};
export const monthKey = (s) => s.slice(0, 7);
export const daysBetween = (a, b) => Math.round((P(b) - P(a)) / 86400000);
export const MONTHS_SHORT = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
export const monthLabel = (k) => { const [y, m] = k.split("-"); return MONTHS_SHORT[+m - 1] + " '" + y.slice(2); };

/* All months Jan 2026 → Dec 2027 */
export const ALL_MONTHS = [];
for (let y = 2026; y <= 2027; y++) for (let m = 1; m <= 12; m++) ALL_MONTHS.push(`${y}-${String(m).padStart(2, "0")}`);

/* ============================= DERIVED ENGINE ============================= */
export function invStatus(inv, today) {
  if (inv.paid) return "Paid";
  if (inv.edate < today) return "Overdue";
  if (inv.edate <= addDays(today, 30)) return "Due Soon";
  if (inv.idate <= today) return "Issued";
  return "Scheduled";
}
export const cashDate = (inv) => (inv.paid && inv.adate ? inv.adate : inv.edate);

// erp: accounting actuals loaded from cashflow_erp_* (src/cashflowErpData.js). With assumptions.useErp (on by default):
// invoices collected in the ERP count as paid, finished months use the accounting outflows, and the balances are
// reset to the bank balance in the books at the end of each finished month that has it.
export function computeModel(state, erp) {
  const { clients, invoices, outflows, assumptions } = state;
  const investments = state.investments || [];
  {
    const today = assumptions.today;
    const esc = assumptions.escalation;
    const useErp = assumptions.useErp !== false && Boolean(erp?.actuals);
    const actual = useErp ? modelActuals(erp.actuals, today) : { anchors: {}, outflows: {}, revenue: {} };
    const acctMonths = erp?.actuals?.months || {};
    const sourceInvoices = useErp ? applyErpPayments(invoices, clients, erp.invoices) : invoices;
    const withStatus = sourceInvoices.map((v) => ({ ...v, status: invStatus(v, today), cash: cashDate(v) }));

    /* monthly outflow map: budget, replaced by the accounting outflows of finished months */
    const areas = Object.keys(outflows);
    const budgetByMonth = {};
    const outflowByMonth = {};
    ALL_MONTHS.forEach((mk, idx) => {
      const mi = idx % 12; const is27 = idx >= 12;
      // 2027: the Outflow Schedule 2027 table when it exists (payroll + rest of expenses), else 2026 × (1 + escalation).
      budgetByMonth[mk] = areas.reduce((s, a) => s + (is27
        ? (state.outflows2027?.[a] ? Number(state.outflows2027[a][mi]) || 0 : (outflows[a][mi] || 0) * (1 + esc))
        : (outflows[a][mi] || 0)), 0);
      outflowByMonth[mk] = actual.outflows[mk] ?? budgetByMonth[mk];
    });
    // Bank balance in the books at each anchored month end resets the balances from the next day on.
    const resetOn = {};
    ALL_MONTHS.forEach((mk) => { if (actual.anchors[mk] != null) resetOn[addMonths(`${mk}-01`, 1)] = actual.anchors[mk]; });

    const investmentByMonth = {};
    ALL_MONTHS.forEach((mk) => { investmentByMonth[mk] = 0; });
    investments.forEach((investment) => {
      const mk = monthKey(investment.date);
      if (investmentByMonth[mk] != null) investmentByMonth[mk] += investment.amount;
    });

    /* monthly summary */
    let projBal = assumptions.opening, realBal = assumptions.opening;
    const monthly = ALL_MONTHS.map((mk) => {
      const inv = withStatus.filter((v) => monthKey(v.cash) === mk);
      const inflow = inv.reduce((s, v) => s + v.amt, 0);
      const paid = inv.filter((v) => v.paid).reduce((s, v) => s + v.amt, 0);
      const investment = investmentByMonth[mk];
      const investmentReceived = investments
        .filter((v) => monthKey(v.date) === mk && v.date <= today)
        .reduce((s, v) => s + v.amount, 0);
      const out = outflowByMonth[mk];
      const net = inflow + investment - out;
      projBal += net; realBal += paid + investmentReceived - out;
      const bank = actual.anchors[mk];
      if (bank != null) { projBal = bank; realBal = bank; }
      const acct = acctMonths[mk];
      return {
        mk, label: monthLabel(mk), inflow, paid, outstanding: inflow - paid, investment, investmentReceived, outflow: out, net, projBal, realBal,
        budgetOutflow: budgetByMonth[mk], outflowActual: actual.outflows[mk] != null, bank: bank ?? null,
        acctRevenue: acct?.revenueUsd ?? null, acctCash: acct?.cashUsd ?? null, acctOutflow: acct?.outflowUsd ?? null,
      };
    });

    /* weekly: balances move day by day so they can be reset to the books at a month end */
    const dayIn = {}, dayPaid = {}, dayInvest = {}, dayInvestRecv = {};
    withStatus.forEach((v) => { dayIn[v.cash] = (dayIn[v.cash] || 0) + v.amt; if (v.paid) dayPaid[v.cash] = (dayPaid[v.cash] || 0) + v.amt; });
    investments.forEach((v) => {
      dayInvest[v.date] = (dayInvest[v.date] || 0) + v.amount;
      if (v.date <= today) dayInvestRecv[v.date] = (dayInvestRecv[v.date] || 0) + v.amount;
    });
    const weeks = [];
    let ws = "2025-12-29";
    let wProj = assumptions.opening, wReal = assumptions.opening;
    let wk = 1;
    while (ws <= "2027-12-31") {
      const we = addDays(ws, 6);
      const inv = withStatus.filter((v) => v.cash >= ws && v.cash <= we);
      const weekInvestments = investments.filter((investment) => investment.date >= ws && investment.date <= we);
      const inflow = inv.reduce((s, v) => s + v.amt, 0);
      const paid = inv.filter((v) => v.paid).reduce((s, v) => s + v.amt, 0);
      const investment = weekInvestments.reduce((s, v) => s + v.amount, 0);
      const investmentReceived = weekInvestments.filter((v) => v.date <= today).reduce((s, v) => s + v.amount, 0);
      let out = 0;
      for (let i = 0; i < 7; i++) {
        const d = addDays(ws, i); const mk = monthKey(d);
        if (resetOn[d] != null) { wProj = resetOn[d]; wReal = resetOn[d]; }
        let dayOut = 0;
        if (outflowByMonth[mk] != null) {
          const dim = new Date(+d.slice(0, 4), +d.slice(5, 7), 0).getDate();
          dayOut = outflowByMonth[mk] / dim;
        }
        out += dayOut;
        wProj += (dayIn[d] || 0) + (dayInvest[d] || 0) - dayOut;
        wReal += (dayPaid[d] || 0) + (dayInvestRecv[d] || 0) - dayOut;
      }
      weeks.push({ wk, ws, we, year: +we.slice(0, 4), inflow, paid, outstanding: inflow - paid, investment, outflow: out, net: inflow + investment - out, projBal: wProj, realBal: wReal, clients: inv, investments: weekInvestments });
      ws = addDays(ws, 7); wk++;
    }

    /* KPIs */
    const total = withStatus.reduce((s, v) => s + v.amt, 0);
    const paidTot = withStatus.filter((v) => v.paid).reduce((s, v) => s + v.amt, 0);
    const overdue = withStatus.filter((v) => v.status === "Overdue");
    const overdueAmt = overdue.reduce((s, v) => s + v.amt, 0);
    const dueSoon = withStatus.filter((v) => v.status === "Due Soon");
    const dueSoonAmt = dueSoon.reduce((s, v) => s + v.amt, 0);
    const y26 = withStatus.filter((v) => v.cash.slice(0, 4) === "2026");
    const y27 = withStatus.filter((v) => v.cash.slice(0, 4) === "2027");
    const billed26 = y26.reduce((s, v) => s + v.amt, 0);
    const billed27 = y27.reduce((s, v) => s + v.amt, 0);
    const collected26 = y26.filter((v) => v.paid).reduce((s, v) => s + v.amt, 0);
    const paidWithDates = withStatus.filter((v) => v.paid && v.adate);
    const dso = paidWithDates.length
      ? paidWithDates.reduce((s, v) => s + daysBetween(v.idate, v.adate), 0) / paidWithDates.length
      : 0;
    const activeClients = clients.filter((c) => c.active).length;

    /* runway: first week projected balance < 0 */
    // Runway looks forward: weeks that end today or later (past weeks are history, e.g. a negative month-end in the books).
    const ahead = weeks.filter((w) => w.we >= today);
    const zeroWeek = ahead.find((w) => w.projBal < 0);
    const zeroWeekReal = ahead.find((w) => w.realBal < 0);
    const minWeek = (ahead.length ? ahead : weeks).reduce((m, w) => (w.projBal < m.projBal ? w : m), (ahead.length ? ahead : weeks)[0]);
    // Past the projection (Dec 2027): balance at its end burned at the 2027 average monthly net (inflows + investments − outflows).
    let runwayEst = null;
    if (!zeroWeek) {
      const m27 = monthly.slice(12);
      const endBal = m27[m27.length - 1].projBal;
      const burn = -m27.reduce((s, m) => s + m.net, 0) / m27.length;
      const end = "2027-12-31";
      if (burn > 0 && endBal > 0) {
        const date = addDays(end, Math.round(endBal / (burn * 12 / 365)));
        runwayEst = { date, months: daysBetween(today, date) / 30.44, burn, endBal };
      } else runwayEst = { date: null, burn, endBal };
    }

    /* concentration: billed by client */
    const byClient = {};
    withStatus.forEach((v) => { byClient[v.client] = (byClient[v.client] || 0) + v.amt; });
    const topClients = Object.entries(byClient).sort((a, b) => b[1] - a[1]);
    const topShare = total ? (topClients[0]?.[1] || 0) / total : 0;

    /* AR aging (unpaid, already invoiced) */
    const ar = withStatus.filter((v) => !v.paid && v.idate <= today);
    const buckets = { Current: [], "1–30": [], "31–60": [], "61–90": [], "90+": [] };
    ar.forEach((v) => {
      const dd = daysBetween(v.edate, today);
      const b = dd <= 0 ? "Current" : dd <= 30 ? "1–30" : dd <= 60 ? "31–60" : dd <= 90 ? "61–90" : "90+";
      buckets[b].push({ ...v, daysOver: dd });
    });

    /* deferred income: revenue recognized per month */
    const deferred = {};
    ALL_MONTHS.forEach((mk) => (deferred[mk] = 0));
    withStatus.forEach((v) => {
      const months = Math.max(1, Math.round((P(v.pe) - P(v.ps)) / 86400000 / 30.4));
      const per = v.amt / months;
      let m = monthKey(v.ps);
      for (let i = 0; i < months; i++) {
        if (deferred[m] != null) deferred[m] += per;
        m = monthKey(addMonths(m + "-01", 1));
      }
    });

    return {
      today, withStatus, monthly, weeks, outflowByMonth, budgetByMonth, areas, useErp,
      erpPaidCount: withStatus.filter((v) => v.erpPaid).length,
      lastAnchor: Object.keys(actual.anchors).filter((mk) => ALL_MONTHS.includes(mk)).sort().pop() || null,
      kpi: {
        total, paidTot, outstanding: total - paidTot, overdueAmt, overdueCount: overdue.length,
        dueSoonAmt, dueSoonCount: dueSoon.length, billed26, billed27, collected26,
        collectionRate26: billed26 ? collected26 / billed26 : 0, dso, activeClients,
        net26: billed26 - (monthly.slice(0, 12).reduce((s, m) => s + m.outflow, 0)),
        out26: monthly.slice(0, 12).reduce((s, m) => s + m.outflow, 0),
        out27: monthly.slice(12).reduce((s, m) => s + m.outflow, 0),
        end26: monthly[11].projBal, end27: monthly[23].projBal,
        zeroWeek, zeroWeekReal, minWeek, runwayEst, topClients, topShare,
      },
      overdue, dueSoon, buckets, deferred,
    };
  }
}
