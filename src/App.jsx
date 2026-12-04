import React, { useState, useMemo, useEffect, useRef } from "react";
import "./cashflow.css";
import {
  ComposedChart, Bar, Line, Area, AreaChart, XAxis, YAxis, Tooltip,
  ResponsiveContainer, CartesianGrid, ReferenceLine, Legend, Cell,
} from "recharts";
import { SEED } from "./seed";
import { loadState, saveState, clearState } from "./storage";
import { supabase } from "./supabaseClient";
import { useMember, canView, canEdit, isSuperAdmin } from "./access";
import AdminWorkspace from "./Admin";
import PdfReader from "./PdfReader";
import UserMenu from "./UserMenu";
import PeopleWorkspace from "./People";
import CapTableView from "./BoardCapTable";
import EsopBoardView from "./BoardEsop";
import SelfServiceWorkspace from "./SelfService";
import LocalEntityView from "./BoardEntities";
import FinancialsTool from "./Consolidation";
import KpisView from "./BoardKpis";
import "./board.css";
import { ERP_ENTITIES, SOURCE_LABELS, applyErpPayments, modelActuals, paymentReview } from "./erpActuals";
import { deleteErpDocument, loadErpDocument, runErpSync, uploadErpDocument, useErpData } from "./cashflowErpData";
import { DOC_ENTITIES, DOC_KINDS, FIGURES_ORDER } from "./contpaqDocs";

const norm = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
import { buildOutflows2027 } from "./outflows2027";

// True when the signed-in member can only view the current module.
const ReadOnlyContext = React.createContext(false);



/* ============================= THEME ============================= */
const T = {
  bg: "#F7F9FC",
  panel: "#FFFFFF",
  ink: "#0F172A",
  sub: "#647084",
  line: "#E2E8F0",
  side: "#FFFFFF",
  sideInk: "#526176",
  sideActive: "#EEF3FF",
  green: "#159B76",
  greenBg: "#E8F6F1",
  red: "#DE3E46",
  redBg: "#FCEBEC",
  amber: "#C77A08",
  amberBg: "#FBF1DF",
  blue: "#2A5AF4",
  blueBg: "#EEF3FF",
  gray: "#647084",
  grayBg: "#F1F4F8",
  mono: "'SF Mono','Cascadia Mono','Roboto Mono',ui-monospace,monospace",
};

const fmt$ = (n, dec = 0) =>
  (n < 0 ? "-$" : "$") +
  Math.abs(n || 0).toLocaleString("en-US", { maximumFractionDigits: dec, minimumFractionDigits: 0 });
const fmtK = (n) => {
  const a = Math.abs(n || 0);
  const s = n < 0 ? "-" : "";
  if (a >= 1e6) return s + "$" + (a / 1e6).toFixed(2) + "M";
  if (a >= 1e3) return s + "$" + (a / 1e3).toFixed(0) + "K";
  return s + "$" + a.toFixed(0);
};
const pct = (n) => ((n || 0) * 100).toFixed(1) + "%";

/* ============================= DATE HELPERS ============================= */
const P = (s) => { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d); };
const iso = (dt) => `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
const addDays = (s, n) => { const d = P(s); d.setDate(d.getDate() + n); return iso(d); };
const addMonths = (s, n) => {
  const d = P(s); const day = d.getDate();
  d.setDate(1); d.setMonth(d.getMonth() + n);
  const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  d.setDate(Math.min(day, last)); return iso(d);
};
const monthKey = (s) => s.slice(0, 7);
const daysBetween = (a, b) => Math.round((P(b) - P(a)) / 86400000);
const fmtD = (s) => { if (!s) return "—"; const d = P(s); return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "2-digit" }); };
const MONTHS_SHORT = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
const monthLabel = (k) => { const [y, m] = k.split("-"); return MONTHS_SHORT[+m - 1] + " '" + y.slice(2); };

const PERIODICITY = { Mensual: 12, Trimestral: 4, Semestral: 2, Anual: 1 };

/* All months Jan 2026 → Dec 2027 */
const ALL_MONTHS = [];
for (let y = 2026; y <= 2027; y++) for (let m = 1; m <= 12; m++) ALL_MONTHS.push(`${y}-${String(m).padStart(2, "0")}`);

/* ============================= INVOICE GENERATION ============================= */
let _id = 1000;
const nid = () => "x" + _id++;

function generateInvoices(client, fromDate, toDate = "2027-12-31") {
  const per = PERIODICITY[client.periodicity] || 12;
  const step = 12 / per;
  const out = [];
  if (!client.start) return out;
  let ps = client.start;
  let i = 0;
  while (ps <= toDate) {
    const pe = addDays(addMonths(ps, step), -1);
    const contractYear = Math.floor(i / per) + 1;
    const end = client.end;
    if (end && ps > end) break;
    if (pe >= fromDate && ps <= toDate) {
      const arr = contractYear === 1 ? client.arr1 : contractYear === 2 ? client.arr2 : client.arr3;
      const amt = Math.round(((arr || 0) / per) * 100) / 100;
      const idate = ps;
      out.push({
        id: nid(), inv: "", client: client.name, ps, pe, cy: contractYear,
        per: client.periodicity, idate, amt,
        edate: addDays(idate, client.delay || 30),
        paid: false, adate: null, auto: true,
      });
    }
    ps = addMonths(ps, step); i++;
  }
  return out;
}

/* ============================= DERIVED ENGINE ============================= */
function invStatus(inv, today) {
  if (inv.paid) return "Paid";
  if (inv.edate < today) return "Overdue";
  if (inv.edate <= addDays(today, 30)) return "Due Soon";
  if (inv.idate <= today) return "Issued";
  return "Scheduled";
}
const cashDate = (inv) => (inv.paid && inv.adate ? inv.adate : inv.edate);

const STATUS_STYLE = {
  Paid: { c: T.green, bg: T.greenBg },
  Overdue: { c: T.red, bg: T.redBg },
  "Due Soon": { c: T.amber, bg: T.amberBg },
  Issued: { c: T.blue, bg: T.blueBg },
  Scheduled: { c: T.gray, bg: T.grayBg },
};

// erp: accounting actuals loaded from cashflow_erp_* (src/CashflowErp.jsx). With assumptions.useErp (on by default):
// invoices collected in the ERP count as paid, finished months use the accounting outflows, and the balances are
// reset to the bank balance in the books at the end of each finished month that has it (the entities loaded, even
// when one is missing; the Contabilidad view flags it).
function useModel(state, erp) {
  const { clients, invoices, outflows, assumptions } = state;
  const investments = state.investments || [];
  return useMemo(() => computeModel(state, erp), [clients, invoices, outflows, state.outflows2027, assumptions, investments, erp]);
}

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

/* ============================= SMALL UI PIECES ============================= */
const Chip = ({ status }) => {
  const s = STATUS_STYLE[status] || STATUS_STYLE.Scheduled;
  return <span style={{ background: s.bg, color: s.c, fontSize: 11, fontWeight: 600, padding: "2px 8px", borderRadius: 999, whiteSpace: "nowrap" }}>{status}</span>;
};

const Card = ({ children, style }) => (
  <div style={{ background: T.panel, border: `1px solid ${T.line}`, borderRadius: 8, padding: 16, boxShadow: "0 2px 10px rgba(15,23,42,.025)", ...style }}>{children}</div>
);

const Kpi = ({ label, value, sub, color }) => (
  <Card style={{ flex: 1, minWidth: 150 }}>
    <div style={{ fontSize: 11, textTransform: "uppercase", letterSpacing: 0.6, color: T.sub, marginBottom: 6 }}>{label}</div>
    <div style={{ fontSize: 22, fontWeight: 700, fontFamily: T.mono, color: color || T.ink, lineHeight: 1.1 }}>{value}</div>
    {sub && <div style={{ fontSize: 12, color: T.sub, marginTop: 4 }}>{sub}</div>}
  </Card>
);

const inputStyle = { border: `1px solid ${T.line}`, borderRadius: 6, padding: "7px 9px", fontSize: 13, width: "100%", boxSizing: "border-box", background: "#fff", color: T.ink };
const Field = ({ label, children }) => (
  <label style={{ display: "block", fontSize: 12, color: T.sub, fontWeight: 600 }}>
    <div style={{ marginBottom: 4 }}>{label}</div>{children}
  </label>
);
const Btn = ({ children, onClick, kind = "primary", small, disabled, title, edit }) => {
  const readOnly = React.useContext(ReadOnlyContext);
  if (edit && readOnly) return null;
  const styles = {
    primary: { background: T.blue, color: "#fff", border: "none" },
    ghost: { background: "#fff", color: T.ink, border: `1px solid ${T.line}` },
    green: { background: T.green, color: "#fff", border: "none" },
    danger: { background: "#fff", color: T.red, border: `1px solid ${T.line}` },
  };
  return (
    <button onClick={onClick} disabled={disabled} title={title}
      style={{ ...styles[kind], borderRadius: 6, padding: small ? "4px 10px" : "8px 14px", fontSize: small ? 12 : 13, fontWeight: 600, cursor: disabled ? "default" : "pointer", opacity: disabled ? 0.5 : 1 }}>
      {children}
    </button>
  );
};

const th = { textAlign: "left", padding: "8px 10px", fontSize: 11, textTransform: "uppercase", letterSpacing: 0.4, color: T.sub, borderBottom: `1px solid ${T.line}`, whiteSpace: "nowrap", position: "sticky", top: 0, background: T.panel, zIndex: 1 };
const td = { padding: "7px 10px", fontSize: 13, borderBottom: `1px solid ${T.line}`, whiteSpace: "nowrap", color: T.ink };
const tdN = { ...td, fontFamily: T.mono, textAlign: "right" };
const thN = { ...th, textAlign: "right" };

const ChartTip = ({ active, payload, label }) => {
  if (!active || !payload?.length) return null;
  return (
    <div style={{ background: "#fff", border: `1px solid ${T.line}`, borderRadius: 8, padding: "8px 12px", fontSize: 12, boxShadow: "0 4px 12px rgba(0,0,0,.08)" }}>
      <div style={{ fontWeight: 700, marginBottom: 4 }}>{label}</div>
      {payload.map((p) => (
        <div key={p.dataKey} style={{ color: p.color || p.stroke, fontFamily: T.mono }}>{p.name}: {fmtK(p.value)}</div>
      ))}
    </div>
  );
};

/* ============================= MODAL ============================= */
const Modal = ({ title, onClose, children, width = 640 }) => (
  <div style={{ position: "fixed", inset: 0, background: "rgba(13,27,42,.45)", zIndex: 50, display: "flex", alignItems: "flex-start", justifyContent: "center", padding: "5vh 16px", overflowY: "auto" }} onClick={onClose}>
    <div onClick={(e) => e.stopPropagation()} style={{ background: "#fff", borderRadius: 12, width: "100%", maxWidth: width, padding: 20, boxShadow: "0 20px 60px rgba(0,0,0,.25)" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14 }}>
        <div style={{ fontSize: 16, fontWeight: 700 }}>{title}</div>
        <button onClick={onClose} style={{ border: "none", background: "none", fontSize: 20, cursor: "pointer", color: T.sub }}>×</button>
      </div>
      {children}
    </div>
  </div>
);

/* ============================= CLIENT FORM ============================= */
const emptyClient = { name: "", country: "", razonCeles: "Celes Technologies Inc", razonCliente: "", periodicity: "Mensual", start: "", end: "", arr1: 0, arr2: 0, arr3: 0, delay: 30, active: true };

function ClientForm({ initial, onSave, onClose, isNew }) {
  const [c, setC] = useState({ ...emptyClient, ...initial });
  const [regen, setRegen] = useState(isNew);
  const set = (k) => (e) => setC({ ...c, [k]: e.target.type === "number" ? +e.target.value : e.target.value });
  const per = PERIODICITY[c.periodicity] || 12;
  const valid = c.name && c.start && c.arr1 > 0;
  return (
    <Modal title={isNew ? "Add client" : `Edit ${c.name}`} onClose={onClose}>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
        <Field label="Client name"><input style={inputStyle} value={c.name} onChange={set("name")} disabled={!isNew} /></Field>
        <Field label="Country"><input style={inputStyle} value={c.country || ""} onChange={set("country")} /></Field>
        <Field label="Razón Social Celes">
          <select style={inputStyle} value={c.razonCeles || ""} onChange={set("razonCeles")}>
            <option>Celes Technologies Inc</option><option>BIAI Technologies SAS</option><option>Xeles SAPI de CV</option>
          </select>
        </Field>
        <Field label="Razón Social Cliente"><input style={inputStyle} value={c.razonCliente || ""} onChange={set("razonCliente")} /></Field>
        <Field label="Billing periodicity">
          <select style={inputStyle} value={c.periodicity} onChange={set("periodicity")}>
            <option>Mensual</option><option>Trimestral</option><option>Semestral</option><option>Anual</option>
          </select>
        </Field>
        <Field label="Payment delay (days)"><input type="number" style={inputStyle} value={c.delay} onChange={set("delay")} /></Field>
        <Field label="Contract start"><input type="date" style={inputStyle} value={c.start || ""} onChange={set("start")} /></Field>
        <Field label="Contract end (blank = ongoing)"><input type="date" style={inputStyle} value={c.end || ""} onChange={set("end")} /></Field>
        <Field label="ARR Year 1 ($)"><input type="number" style={inputStyle} value={c.arr1} onChange={set("arr1")} /></Field>
        <Field label="ARR Year 2 ($)"><input type="number" style={inputStyle} value={c.arr2} onChange={set("arr2")} /></Field>
        <Field label="ARR Year 3 ($)"><input type="number" style={inputStyle} value={c.arr3} onChange={set("arr3")} /></Field>
        <Field label="Active">
          <select style={inputStyle} value={c.active ? "Yes" : "No"} onChange={(e) => setC({ ...c, active: e.target.value === "Yes" })}>
            <option>Yes</option><option>No</option>
          </select>
        </Field>
      </div>
      <div style={{ marginTop: 12, background: T.blueBg, borderRadius: 8, padding: "10px 12px", fontSize: 12.5, color: "#1E3A8A" }}>
        Per-invoice amount: <b style={{ fontFamily: T.mono }}>{fmt$((c.arr1 || 0) / per)}</b> (Y1) · <b style={{ fontFamily: T.mono }}>{fmt$((c.arr2 || 0) / per)}</b> (Y2) — {per} invoice{per > 1 ? "s" : ""}/year, paid {c.delay} days after invoice.
      </div>
      {!isNew && (
        <label style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 12, fontSize: 13 }}>
          <input type="checkbox" checked={regen} onChange={(e) => setRegen(e.target.checked)} />
          Regenerate future unpaid invoices with these terms (paid invoices are never touched)
        </label>
      )}
      <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 16 }}>
        <Btn kind="ghost" onClick={onClose}>Cancel</Btn>
        <Btn disabled={!valid} onClick={() => onSave(c, regen)}>{isNew ? "Add client + generate invoices" : "Save changes"}</Btn>
      </div>
    </Modal>
  );
}

/* ============================= INVOICE FORM ============================= */
function InvoiceForm({ initial, clients, onSave, onClose }) {
  const [v, setV] = useState({ ...initial });
  const set = (k) => (e) => setV({ ...v, [k]: e.target.type === "number" ? +e.target.value : e.target.value });
  return (
    <Modal title={initial.id ? "Edit invoice" : "Add manual invoice"} onClose={onClose} width={560}>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
        <Field label="Invoice #"><input style={inputStyle} value={v.inv || ""} onChange={set("inv")} placeholder="FV-2-470" /></Field>
        <Field label="Client">
          <select style={inputStyle} value={v.client} onChange={set("client")}>
            {clients.map((c) => <option key={c.name}>{c.name}</option>)}
          </select>
        </Field>
        <Field label="Invoice date"><input type="date" style={inputStyle} value={v.idate || ""} onChange={set("idate")} /></Field>
        <Field label="Amount ($)"><input type="number" style={inputStyle} value={v.amt} onChange={set("amt")} /></Field>
        <Field label="Period start"><input type="date" style={inputStyle} value={v.ps || ""} onChange={set("ps")} /></Field>
        <Field label="Period end"><input type="date" style={inputStyle} value={v.pe || ""} onChange={set("pe")} /></Field>
        <Field label="Expected payment"><input type="date" style={inputStyle} value={v.edate || ""} onChange={set("edate")} /></Field>
        <Field label="Paid?">
          <select style={inputStyle} value={v.paid ? "Yes" : "No"} onChange={(e) => setV({ ...v, paid: e.target.value === "Yes" })}>
            <option>No</option><option>Yes</option>
          </select>
        </Field>
        {v.paid && <Field label="Actual payment date"><input type="date" style={inputStyle} value={v.adate || ""} onChange={set("adate")} /></Field>}
      </div>
      <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 16 }}>
        <Btn kind="ghost" onClick={onClose}>Cancel</Btn>
        <Btn disabled={!v.client || !v.idate || !v.amt} onClick={() => onSave(v)}>Save invoice</Btn>
      </div>
    </Modal>
  );
}

function InvestmentForm({ initial, onSave, onClose }) {
  const [investment, setInvestment] = useState({ ...initial });
  const set = (key) => (e) => setInvestment({
    ...investment,
    [key]: e.target.type === "number" ? +e.target.value : e.target.value,
  });
  const valid = investment.thirdParty.trim() && investment.date && investment.amount > 0;
  return (
    <Modal title={investment.id ? "Edit investment" : "Add investment"} onClose={onClose} width={520}>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
        <Field label="Third party / investor">
          <input style={inputStyle} value={investment.thirdParty} onChange={set("thirdParty")} autoFocus />
        </Field>
        <Field label="Amount ($)">
          <input type="number" min="0.01" step="0.01" style={inputStyle} value={investment.amount} onChange={set("amount")} />
        </Field>
        <Field label="Investment date">
          <input type="date" style={inputStyle} value={investment.date} onChange={set("date")} />
        </Field>
      </div>
      <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 16 }}>
        <Btn kind="ghost" onClick={onClose}>Cancel</Btn>
        <Btn disabled={!valid} onClick={() => onSave({ ...investment, thirdParty: investment.thirdParty.trim() })}>Save investment</Btn>
      </div>
    </Modal>
  );
}

/* ============================= VIEWS ============================= */

function InvestmentsView({ state, setState, today }) {
  const [editing, setEditing] = useState(null);
  const investments = state.investments || [];
  const total = investments.reduce((sum, investment) => sum + investment.amount, 0);
  const save = (investment) => {
    setState((current) => ({
      ...current,
      investments: investment.id
        ? (current.investments || []).map((item) => item.id === investment.id ? investment : item)
        : [...(current.investments || []), { ...investment, id: nid() }],
    }));
    setEditing(null);
  };
  const remove = (id) => {
    if (!window.confirm("Delete this investment?")) return;
    setState((current) => ({ ...current, investments: (current.investments || []).filter((item) => item.id !== id) }));
  };

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap", marginBottom: 12 }}>
        <div style={{ fontSize: 13, color: T.sub }}>Investments are cash inflows on their investment date and affect projected and real cash balances.</div>
        <Btn edit onClick={() => setEditing({ thirdParty: "", amount: 0, date: today })}>+ Add investment</Btn>
      </div>
      <Card style={{ padding: 0, overflow: "auto", maxHeight: "70vh" }}>
        <table style={{ borderCollapse: "collapse", width: "100%" }}>
          <thead><tr>
            <th style={th}>Date</th><th style={th}>Third party / investor</th><th style={thN}>Amount</th><th style={th}>Actions</th>
          </tr></thead>
          <tbody>
            {investments.slice().sort((a, b) => b.date.localeCompare(a.date)).map((investment) => (
              <tr key={investment.id}>
                <td style={td}>{fmtD(investment.date)}</td>
                <td style={{ ...td, fontWeight: 600 }}>{investment.thirdParty}</td>
                <td style={{ ...tdN, color: T.green }}>{fmt$(investment.amount, 2)}</td>
                <td style={{ ...td, display: "flex", gap: 6 }}>
                  <Btn edit small kind="ghost" onClick={() => setEditing({ ...investment })}>Edit</Btn>
                  <Btn edit small kind="danger" onClick={() => remove(investment.id)}>Delete</Btn>
                </td>
              </tr>
            ))}
            {investments.length === 0 && <tr><td style={{ ...td, color: T.sub }} colSpan={4}>No investments recorded.</td></tr>}
          </tbody>
          <tfoot><tr style={{ background: T.grayBg }}>
            <td style={{ ...td, fontWeight: 700 }} colSpan={2}>Total investments</td>
            <td style={{ ...tdN, fontWeight: 800 }}>{fmt$(total, 2)}</td>
            <td style={td}></td>
          </tr></tfoot>
        </table>
      </Card>
      {editing && <InvestmentForm initial={editing} onClose={() => setEditing(null)} onSave={save} />}
    </div>
  );
}

function DashboardView({ M, A, go }) {
  const { kpi, monthly, overdue, dueSoon } = M;
  const zeroLabel = kpi.zeroWeek ? fmtD(kpi.zeroWeek.ws) : null;
  const est = kpi.runwayEst;
  const chartData = monthly.map((m) => ({ label: m.label, Inflows: m.inflow, Investments: m.investment, Outflows: -m.outflow, "Projected balance": m.projBal, "Real balance (paid only)": m.realBal }));
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      {/* Runway strip — the signature element */}
      <Card style={{ padding: 0, overflow: "hidden" }}>
        <div style={{ display: "flex", flexWrap: "wrap" }}>
          <div style={{ padding: 20, minWidth: 260, borderRight: `1px solid ${T.line}` }}>
            <div style={{ fontSize: 11, textTransform: "uppercase", letterSpacing: 0.6, color: T.sub }}>Projected cash runway</div>
            <div style={{ fontSize: 30, fontWeight: 800, fontFamily: T.mono, color: kpi.zeroWeek ? T.red : T.green, margin: "6px 0 2px" }}>
              {kpi.zeroWeek ? zeroLabel : est?.date ? `~${P(est.date).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}` : "No run-out"}
            </div>
            {est?.date && <div style={{ fontSize: 13, fontWeight: 650, color: T.ink, marginBottom: 4 }}>≈ {est.months.toFixed(1)} months from today (estimate)</div>}
            <div style={{ fontSize: 12.5, color: T.sub }}>
              {kpi.zeroWeek
                ? <>Projected balance goes negative the week of <b>{zeroLabel}</b>, assuming all scheduled invoices are collected on time.</>
                : <>Balance stays positive through Dec 2027 (end of the projection), ending at <b>{fmtK(est.endBal)}</b>.{" "}
                  {est.date
                    ? <>After that, at the 2027 average net burn of <b>{fmtK(est.burn)}/month</b>, cash would last until about <b>{fmtD(est.date)}</b>.</>
                    : <>The 2027 average month is cash-positive ({fmtK(-est.burn)}/month), so the balance does not run out at that pace.</>}
                  {kpi.minWeek ? <> Lowest point in the projection: {fmtK(kpi.minWeek.projBal)} the week of {fmtD(kpi.minWeek.ws)}.</> : null}</>}
            </div>
            {M.useErp && M.lastAnchor && (
              <div style={{ fontSize: 12, color: T.sub, marginTop: 6 }}>Starts from the bank balance in the books at the end of {monthLabel(M.lastAnchor)} (Contabilidad (ERP)).</div>
            )}
            {kpi.zeroWeekReal && (
              <div style={{ fontSize: 12.5, color: T.red, marginTop: 6 }}>
                ⚠ Counting <b>only cash already received</b>, the balance would run out the week of <b>{fmtD(kpi.zeroWeekReal.ws)}</b> — collections keep the company alive.
              </div>
            )}
          </div>
          <div style={{ flex: 1, minWidth: 300, height: 150, padding: "12px 12px 0" }}>
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={monthly.map((m) => ({ label: m.label, bal: m.projBal }))} margin={{ top: 8, right: 8, left: 8, bottom: 0 }}>
                <defs>
                  <linearGradient id="rg" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor={T.blue} stopOpacity={0.25} /><stop offset="100%" stopColor={T.blue} stopOpacity={0} />
                  </linearGradient>
                </defs>
                <XAxis dataKey="label" tick={{ fontSize: 10, fill: T.sub }} interval={2} axisLine={false} tickLine={false} />
                <YAxis hide />
                <Tooltip content={<ChartTip />} />
                <ReferenceLine y={0} stroke={T.red} strokeDasharray="4 3" />
                <Area type="monotone" dataKey="bal" name="Projected balance" stroke={T.blue} strokeWidth={2} fill="url(#rg)" />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </div>
      </Card>

      <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
        <Kpi label="Total billed 2026–27" value={fmtK(kpi.total)} sub={`${kpi.activeClients} active clients`} />
        <Kpi label="Collected to date" value={fmtK(kpi.paidTot)} color={T.green} sub={`${pct(kpi.collectionRate26)} of 2026 billing`} />
        <Kpi label="Overdue" value={fmtK(kpi.overdueAmt)} color={T.red} sub={`${kpi.overdueCount} invoices — collect now`} />
        <Kpi label="Due next 30 days" value={fmtK(kpi.dueSoonAmt)} color={T.amber} sub={`${kpi.dueSoonCount} invoices`} />
        <Kpi label="Avg days to collect (DSO)" value={Math.round(kpi.dso) + " d"} sub="invoice → cash, paid invoices" />
      </div>

      <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
        <Kpi label="2026 billed / outflows" value={fmtK(kpi.billed26) + " / " + fmtK(kpi.out26)} sub={`Net ${fmtK(kpi.billed26 - kpi.out26)}`} color={kpi.billed26 - kpi.out26 < 0 ? T.red : T.green} />
        <Kpi label="2027 billed / outflows" value={fmtK(kpi.billed27) + " / " + fmtK(kpi.out27)} sub={`Net ${fmtK(kpi.billed27 - kpi.out27)}`} color={kpi.billed27 - kpi.out27 < 0 ? T.red : T.green} />
        <Kpi label="2026 year-end balance" value={fmtK(kpi.end26)} color={kpi.end26 < 0 ? T.red : T.ink} />
        <Kpi label="2027 year-end balance" value={fmtK(kpi.end27)} color={kpi.end27 < 0 ? T.red : T.ink} />
        <Kpi label="Top-client concentration" value={pct(kpi.topShare)} sub={kpi.topClients[0]?.[0] || ""} color={kpi.topShare > 0.2 ? T.amber : T.ink} />
      </div>

      <Card>
        <div style={{ fontWeight: 700, marginBottom: 4 }}>Monthly cash flow — inflows vs outflows, projected & real balance</div>
        <div style={{ fontSize: 12, color: T.sub, marginBottom: 10 }}>
          The gap between the two lines is money billed but not yet collected{M.useErp && M.lastAnchor ? ` since the last month with bank balances in the books (${monthLabel(M.lastAnchor)}), where both lines equal the books` : ""}.
          {" "}Outflows: accounting actuals for closed months with complete data, else the Outflow Schedule (2027 from its 2027 table).
        </div>
        <div style={{ height: 300 }}>
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={chartData} margin={{ top: 8, right: 8, left: 8, bottom: 0 }}>
              <CartesianGrid stroke={T.line} vertical={false} />
              <XAxis dataKey="label" tick={{ fontSize: 10, fill: T.sub }} interval={1} axisLine={false} tickLine={false} />
              <YAxis tickFormatter={fmtK} tick={{ fontSize: 10, fill: T.sub }} axisLine={false} tickLine={false} width={54} />
              <Tooltip content={<ChartTip />} />
              <Legend wrapperStyle={{ fontSize: 12 }} />
              <ReferenceLine y={0} stroke={T.sub} />
              <Bar dataKey="Inflows" fill={T.green} radius={[3, 3, 0, 0]} barSize={9} />
              <Bar dataKey="Investments" fill={T.blue} radius={[3, 3, 0, 0]} barSize={9} />
              <Bar dataKey="Outflows" fill="#C9535A" radius={[0, 0, 3, 3]} barSize={9} />
              <Line dataKey="Projected balance" stroke={T.blue} strokeWidth={2} dot={false} />
              <Line dataKey="Real balance (paid only)" stroke={T.ink} strokeWidth={2} strokeDasharray="5 4" dot={false} />
            </ComposedChart>
          </ResponsiveContainer>
        </div>
      </Card>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(340px,1fr))", gap: 16 }}>
        <Card>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
            <div style={{ fontWeight: 700, color: T.red }}>🔴 Urgent collections ({M.overdue.length})</div>
            <Btn small kind="ghost" onClick={() => go("invoices")}>Open invoices →</Btn>
          </div>
          {overdue.length === 0 && <div style={{ fontSize: 13, color: T.sub }}>Nothing overdue. 🎉</div>}
          {overdue.slice().sort((a, b) => a.edate.localeCompare(b.edate)).slice(0, 8).map((v) => (
            <div key={v.id} style={{ display: "flex", justifyContent: "space-between", padding: "6px 0", borderBottom: `1px solid ${T.line}`, fontSize: 13 }}>
              <span>{v.client} <span style={{ color: T.sub }}>{v.inv || ""}</span></span>
              <span style={{ fontFamily: T.mono }}>{fmt$(v.amt)} · <span style={{ color: T.red }}>{daysBetween(v.edate, M.today)}d late</span></span>
            </div>
          ))}
        </Card>
        <Card>
          <div style={{ fontWeight: 700, color: T.amber, marginBottom: 8 }}>🟡 Coming due (30 days)</div>
          {dueSoon.length === 0 && <div style={{ fontSize: 13, color: T.sub }}>Nothing due in the next 30 days.</div>}
          {dueSoon.slice().sort((a, b) => a.edate.localeCompare(b.edate)).slice(0, 8).map((v) => (
            <div key={v.id} style={{ display: "flex", justifyContent: "space-between", padding: "6px 0", borderBottom: `1px solid ${T.line}`, fontSize: 13 }}>
              <span>{v.client}</span>
              <span style={{ fontFamily: T.mono }}>{fmt$(v.amt)} · {fmtD(v.edate)}</span>
            </div>
          ))}
        </Card>
      </div>
    </div>
  );
}

function ClientsView({ state, setState, M }) {
  const [editing, setEditing] = useState(null);
  const [isNew, setIsNew] = useState(false);
  const clients = state.clients;
  const billedBy = {};
  M.withStatus.forEach((v) => (billedBy[v.client] = (billedBy[v.client] || 0) + v.amt));

  const save = (c, regen) => {
    setState((s) => {
      let clients2, invoices2 = s.invoices;
      if (isNew) {
        clients2 = [...s.clients, c];
        invoices2 = [...s.invoices, ...generateInvoices(c, "2026-01-01")];
      } else {
        clients2 = s.clients.map((x) => (x.name === c.name ? c : x));
        if (regen) {
          invoices2 = s.invoices.filter((v) => !(v.client === c.name && !v.paid && v.idate >= s.assumptions.today));
          const gen = generateInvoices(c, s.assumptions.today).filter((g) => g.idate >= s.assumptions.today);
          invoices2 = [...invoices2, ...gen];
        }
      }
      return { ...s, clients: clients2, invoices: invoices2 };
    });
    setEditing(null);
  };

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
        <div style={{ fontSize: 13, color: T.sub }}>Adding a client generates its full 2026–27 invoice schedule automatically. Editing terms can regenerate future unpaid invoices.</div>
        <Btn edit onClick={() => { setIsNew(true); setEditing({ ...emptyClient }); }}>+ Add client</Btn>
      </div>
      <Card style={{ padding: 0, overflow: "auto", maxHeight: "70vh" }}>
        <table style={{ borderCollapse: "collapse", width: "100%" }}>
          <thead><tr>
            <th style={th}>Client</th><th style={th}>Country</th><th style={th}>Entity (Celes)</th><th style={th}>Periodicity</th>
            <th style={th}>Start</th><th style={th}>End</th>
            <th style={thN}>ARR Y1</th><th style={thN}>ARR Y2</th><th style={thN}>ARR Y3</th>
            <th style={thN}>Delay</th><th style={thN}>Billed 26–27</th><th style={th}>Active</th><th style={th}></th>
          </tr></thead>
          <tbody>
            {clients.slice().sort((a, b) => (b.active - a.active) || a.name.localeCompare(b.name)).map((c) => (
              <tr key={c.name} style={{ opacity: c.active ? 1 : 0.45 }}>
                <td style={{ ...td, fontWeight: 600 }}>{c.name}</td>
                <td style={td}>{c.country}</td>
                <td style={{ ...td, fontSize: 12, color: T.sub }}>{c.razonCeles}</td>
                <td style={td}>{c.periodicity}</td>
                <td style={td}>{fmtD(c.start)}</td>
                <td style={td}>{c.end ? fmtD(c.end) : "—"}</td>
                <td style={tdN}>{fmt$(c.arr1)}</td><td style={tdN}>{fmt$(c.arr2)}</td><td style={tdN}>{fmt$(c.arr3)}</td>
                <td style={tdN}>{c.delay}d</td>
                <td style={tdN}>{fmt$(billedBy[c.name] || 0)}</td>
                <td style={td}>{c.active ? <span style={{ color: T.green, fontWeight: 700 }}>Yes</span> : "No"}</td>
                <td style={td}><Btn edit small kind="ghost" onClick={() => { setIsNew(false); setEditing({ ...c }); }}>Edit</Btn></td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      {editing && <ClientForm initial={editing} isNew={isNew} onClose={() => setEditing(null)} onSave={save} />}
    </div>
  );
}

function InvoicesView({ state, setState, M }) {
  const [status, setStatus] = useState("All");
  const [client, setClient] = useState("All");
  const [year, setYear] = useState("All");
  const [q, setQ] = useState("");
  const [editing, setEditing] = useState(null);
  const list = M.withStatus.filter((v) =>
    (status === "All" || v.status === status) &&
    (client === "All" || v.client === client) &&
    (year === "All" || v.cash.slice(0, 4) === year) &&
    (!q || (v.client + " " + (v.inv || "")).toLowerCase().includes(q.toLowerCase()))
  ).sort((a, b) => a.idate.localeCompare(b.idate));
  const sum = list.reduce((s, v) => s + v.amt, 0);

  const markPaid = (id) => setState((s) => ({ ...s, invoices: s.invoices.map((v) => v.id === id ? { ...v, paid: true, adate: s.assumptions.today } : v) }));
  const undoPaid = (id) => setState((s) => ({ ...s, invoices: s.invoices.map((v) => v.id === id ? { ...v, paid: false, adate: null } : v) }));
  const del = (id) => setState((s) => ({ ...s, invoices: s.invoices.filter((v) => v.id !== id) }));
  const saveInv = (v) => {
    setState((s) => ({ ...s, invoices: v.id ? s.invoices.map((x) => x.id === v.id ? { ...v } : x) : [...s.invoices, { ...v, id: nid() }] }));
    setEditing(null);
  };
  const clientNames = state.clients.map((c) => c.name).sort();

  return (
    <div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginBottom: 12 }}>
        <input style={{ ...inputStyle, width: 180 }} placeholder="Search client / inv #" value={q} onChange={(e) => setQ(e.target.value)} />
        <select style={{ ...inputStyle, width: 130 }} value={status} onChange={(e) => setStatus(e.target.value)}>
          {["All", "Overdue", "Due Soon", "Issued", "Scheduled", "Paid"].map((s) => <option key={s}>{s}</option>)}
        </select>
        <select style={{ ...inputStyle, width: 170 }} value={client} onChange={(e) => setClient(e.target.value)}>
          <option>All</option>{clientNames.map((c) => <option key={c}>{c}</option>)}
        </select>
        <select style={{ ...inputStyle, width: 100 }} value={year} onChange={(e) => setYear(e.target.value)}>
          <option>All</option><option>2026</option><option>2027</option>
        </select>
        <div style={{ marginLeft: "auto", display: "flex", gap: 8, alignItems: "center" }}>
          <span style={{ fontSize: 13, color: T.sub }}>{list.length} invoices · <b style={{ fontFamily: T.mono, color: T.ink }}>{fmt$(sum)}</b></span>
          <Btn edit onClick={() => setEditing({ inv: "", client: clientNames[0], ps: M.today, pe: addMonths(M.today, 1), idate: M.today, amt: 0, edate: addDays(M.today, 30), paid: false, adate: null })}>+ Manual invoice</Btn>
        </div>
      </div>
      <Card style={{ padding: 0, overflow: "auto", maxHeight: "70vh" }}>
        <table style={{ borderCollapse: "collapse", width: "100%" }}>
          <thead><tr>
            <th style={th}>Inv #</th><th style={th}>Client</th><th style={th}>Period</th><th style={th}>CY</th>
            <th style={th}>Invoice date</th><th style={thN}>Amount</th><th style={th}>Expected pay</th>
            <th style={th}>Status</th><th style={th}>Paid on</th><th style={th}>Actions</th>
          </tr></thead>
          <tbody>
            {list.map((v) => (
              <tr key={v.id} style={{ background: v.status === "Overdue" ? "#FFF7F7" : undefined }}>
                <td style={{ ...td, fontFamily: T.mono, fontSize: 12 }}>{v.inv || <span style={{ color: T.sub }}>auto</span>}</td>
                <td style={{ ...td, fontWeight: 600 }}>{v.client}</td>
                <td style={{ ...td, fontSize: 12, color: T.sub }}>{fmtD(v.ps)} → {fmtD(v.pe)}</td>
                <td style={td}>{v.cy || "—"}</td>
                <td style={td}>{fmtD(v.idate)}</td>
                <td style={tdN}>{fmt$(v.amt)}</td>
                <td style={td}>{fmtD(v.edate)}{v.status === "Overdue" && <span style={{ color: T.red, fontSize: 11 }}> ({daysBetween(v.edate, M.today)}d)</span>}</td>
                <td style={td}><Chip status={v.status} /></td>
                <td style={td}>{v.adate ? fmtD(v.adate) : "—"}{v.erpPaid && <span title={`Cobro registrado en ${SOURCE_LABELS[v.erp.source]} (${v.erp.number})`} style={{ marginLeft: 6, fontSize: 10.5, fontWeight: 700, color: T.blue, background: T.blueBg, borderRadius: 999, padding: "1px 6px" }}>ERP</span>}</td>
                <td style={{ ...td, display: "flex", gap: 6 }}>
                  {!v.paid
                    ? <Btn edit small kind="green" onClick={() => markPaid(v.id)} title="Mark paid today">✓ Paid</Btn>
                    : v.erpPaid ? null : <Btn edit small kind="ghost" onClick={() => undoPaid(v.id)}>Undo</Btn>}
                  {/* Edit the stored invoice, not the copy with the ERP collection applied. */}
                  <Btn edit small kind="ghost" onClick={() => setEditing({ ...(state.invoices.find((x) => x.id === v.id) || v) })}>Edit</Btn>
                  {!v.paid && <Btn edit small kind="danger" onClick={() => del(v.id)}>✕</Btn>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      {editing && <InvoiceForm initial={editing} clients={state.clients} onClose={() => setEditing(null)} onSave={saveInv} />}
    </div>
  );
}

function WeeklyView({ M }) {
  const [year, setYear] = useState(2026);
  const weeks = M.weeks.filter((w) => w.year === year || (year === 2026 && w.ws === "2025-12-29"));
  return (
    <div>
      <div style={{ display: "flex", gap: 8, marginBottom: 12, alignItems: "center" }}>
        {[2026, 2027].map((y) => (
          <Btn key={y} small kind={year === y ? "primary" : "ghost"} onClick={() => setYear(y)}>{y}</Btn>
        ))}
        <span style={{ fontSize: 12.5, color: T.sub, marginLeft: 8 }}>Red rows = projected balance below zero that week. "Real" counts only invoices already collected.</span>
      </div>
      <Card style={{ padding: 0, overflow: "auto", maxHeight: "72vh" }}>
        <table style={{ borderCollapse: "collapse", width: "100%" }}>
          <thead><tr>
            <th style={th}>Wk</th><th style={th}>Week</th>
            <th style={thN}>Collected</th><th style={thN}>Invoice due</th><th style={thN}>Investments</th><th style={thN}>Total in</th>
            <th style={thN}>Outflow</th><th style={thN}>Net</th><th style={thN}>Proj. balance</th><th style={thN}>Real balance</th>
            <th style={th}>Receipts / investors</th>
          </tr></thead>
          <tbody>
            {weeks.map((w) => (
              <tr key={w.ws} style={{ background: w.projBal < 0 ? "#FFF3F3" : undefined }}>
                <td style={{ ...td, color: T.sub }}>{w.wk}</td>
                <td style={td}>{fmtD(w.ws)} – {fmtD(w.we)}</td>
                <td style={{ ...tdN, color: T.green }}>{w.paid ? fmt$(w.paid) : "—"}</td>
                <td style={{ ...tdN, color: T.blue }}>{w.outstanding ? fmt$(w.outstanding) : "—"}</td>
                <td style={{ ...tdN, color: T.blue }}>{w.investment ? fmt$(w.investment) : "—"}</td>
                <td style={tdN}>{w.inflow + w.investment ? fmt$(w.inflow + w.investment) : "—"}</td>
                <td style={{ ...tdN, color: "#A33" }}>{fmt$(w.outflow)}</td>
                <td style={{ ...tdN, color: w.net < 0 ? T.red : T.green }}>{fmt$(w.net)}</td>
                <td style={{ ...tdN, fontWeight: 700, color: w.projBal < 0 ? T.red : T.ink }}>{fmt$(w.projBal)}</td>
                <td style={{ ...tdN, color: w.realBal < 0 ? T.red : T.sub }}>{fmt$(w.realBal)}</td>
                <td style={{ ...td, fontSize: 11.5, color: T.sub, whiteSpace: "normal", maxWidth: 260 }}>
                  {[...w.clients.map((c) => c.client + " " + fmtK(c.amt)), ...w.investments.map((v) => v.thirdParty + " " + fmtK(v.amount))].join(" · ")}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </div>
  );
}

function ReportsView({ M }) {
  const [year, setYear] = useState(Number(M.today.slice(0, 4)));
  const [expandedMonth, setExpandedMonth] = useState(null);
  const months = MONTHS_SHORT.map((_, index) => `${year}-${String(index + 1).padStart(2, "0")}`);
  const report = months.map((mk) => {
    const monthStart = `${mk}-01`;
    const monthEnd = iso(new Date(Number(year), Number(mk.slice(5, 7)), 0));
    const monthInvoices = M.withStatus.filter((invoice) => monthKey(invoice.idate) === mk);
    const byClient = Object.values(monthInvoices.reduce((groups, invoice) => {
      const group = groups[invoice.client] || { client: invoice.client, billed: 0, scheduled: 0, count: 0 };
      if (invoice.idate <= M.today) group.billed += invoice.amt;
      else group.scheduled += invoice.amt;
      group.count += 1;
      groups[invoice.client] = group;
      return groups;
    }, {})).sort((a, b) => (b.billed + b.scheduled) - (a.billed + a.scheduled));
    const billed = monthInvoices
      .filter((invoice) => invoice.idate <= M.today)
      .reduce((sum, invoice) => sum + invoice.amt, 0);
    const scheduled = monthInvoices
      .filter((invoice) => invoice.idate > M.today)
      .reduce((sum, invoice) => sum + invoice.amt, 0);
    const mrr = M.withStatus.reduce((sum, invoice) => {
      if (invoice.ps > monthEnd || invoice.pe < monthStart) return sum;
      const serviceMonths = Math.max(1, Math.round((P(invoice.pe) - P(invoice.ps)) / 86400000 / 30.4));
      return sum + invoice.amt / serviceMonths;
    }, 0);
    return { mk, billed, scheduled, mrr, arr: mrr * 12, byClient };
  });
  let ytd = 0;
  const rows = report.map((month) => {
    if (month.mk <= monthKey(M.today)) ytd += month.billed;
    return { ...month, ytd };
  });
  const referenceYear = Number(M.today.slice(0, 4));
  const ytdThrough = year < referenceYear ? `${year}-12-31` : M.today;
  const runRateMonth = year < referenceYear
    ? rows[11]
    : year > Number(M.today.slice(0, 4))
      ? rows[11]
      : rows[Number(M.today.slice(5, 7)) - 1];
  const chart = rows.map((month) => ({
    label: monthLabel(month.mk),
    "Billed actual": month.billed,
    "Scheduled billing": month.scheduled,
    MRR: month.mrr,
  }));

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <label htmlFor="report-year" style={{ fontSize: 13, color: T.sub, fontWeight: 600 }}>Report year</label>
        <select id="report-year" style={{ ...inputStyle, width: 120 }} value={year} onChange={(e) => setYear(+e.target.value)}>
          {[2026, 2027].map((value) => <option key={value} value={value}>{value}</option>)}
        </select>
        <span style={{ fontSize: 12, color: T.sub }}>Actual billing includes invoices dated on or before {fmtD(M.today)}; future invoice dates are shown as scheduled.</span>
      </div>

      <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
        <Kpi label={`${year} billed YTD`} value={fmtK(ytd)} sub={`Through ${fmtD(ytdThrough)}`} />
        <Kpi label={`MRR · ${monthLabel(runRateMonth.mk)}`} value={fmtK(runRateMonth.mrr)} sub="Monthly recurring run rate" color={T.blue} />
        <Kpi label={`ARR · ${monthLabel(runRateMonth.mk)}`} value={fmtK(runRateMonth.arr)} sub="MRR × 12" color={T.green} />
      </div>

      <Card>
        <div style={{ fontWeight: 700, marginBottom: 4 }}>Monthly billing and recurring revenue</div>
        <div style={{ fontSize: 12, color: T.sub, marginBottom: 10 }}>MRR is normalized from invoice amounts across their service periods; ARR is the monthly run rate annualized.</div>
        <div style={{ height: 280 }}>
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={chart} margin={{ top: 8, right: 8, left: 8, bottom: 0 }}>
              <CartesianGrid stroke={T.line} vertical={false} />
              <XAxis dataKey="label" tick={{ fontSize: 10, fill: T.sub }} interval={0} axisLine={false} tickLine={false} />
              <YAxis tickFormatter={fmtK} tick={{ fontSize: 10, fill: T.sub }} axisLine={false} tickLine={false} width={54} />
              <Tooltip content={<ChartTip />} />
              <Legend wrapperStyle={{ fontSize: 12 }} />
              <ReferenceLine y={0} stroke={T.sub} />
              <Bar dataKey="Billed actual" fill={T.green} barSize={14} />
              <Bar dataKey="Scheduled billing" fill="#9DC7F5" barSize={14} />
              <Line dataKey="MRR" stroke={T.blue} strokeWidth={2} dot={false} />
            </ComposedChart>
          </ResponsiveContainer>
        </div>
      </Card>

      <Card style={{ padding: 0, overflow: "auto", maxHeight: "65vh" }}>
        <table style={{ borderCollapse: "collapse", width: "100%" }}>
          <thead><tr>
            <th style={th}>Month</th><th style={thN}>Billed</th><th style={thN}>Scheduled</th>
            <th style={thN}>Billed YTD</th><th style={thN}>MRR</th><th style={thN}>ARR</th>
          </tr></thead>
          <tbody>
            {rows.map((month) => (
              <React.Fragment key={month.mk}>
                <tr>
                  <td style={td}>
                    <button type="button" aria-expanded={expandedMonth === month.mk}
                      onClick={() => setExpandedMonth(expandedMonth === month.mk ? null : month.mk)}
                      style={{ display: "flex", alignItems: "center", gap: 7, border: 0, background: "transparent", color: T.ink, padding: 0, font: "inherit", fontWeight: 600, cursor: "pointer" }}>
                      <span aria-hidden="true" style={{ width: 12, color: T.sub }}>{expandedMonth === month.mk ? "▾" : "▸"}</span>
                      {monthLabel(month.mk)}
                    </button>
                  </td>
                  <td style={{ ...tdN, color: T.green }}>{month.billed ? fmt$(month.billed) : "—"}</td>
                  <td style={{ ...tdN, color: T.sub }}>{month.scheduled ? fmt$(month.scheduled) : "—"}</td>
                  <td style={tdN}>{month.mk <= monthKey(M.today) ? fmt$(month.ytd) : "—"}</td>
                  <td style={{ ...tdN, color: T.blue }}>{fmt$(month.mrr)}</td>
                  <td style={{ ...tdN, color: T.green }}>{fmt$(month.arr)}</td>
                </tr>
                {expandedMonth === month.mk && (
                  <tr>
                    <td colSpan={6} style={{ padding: "0 10px 12px 28px", borderBottom: `1px solid ${T.line}` }}>
                      <table style={{ borderCollapse: "collapse", width: "100%" }}>
                        <thead><tr>
                          <th style={th}>Client</th><th style={thN}>Billed</th><th style={thN}>Scheduled</th><th style={thN}>Invoices</th>
                        </tr></thead>
                        <tbody>
                          {month.byClient.map((client) => (
                            <tr key={client.client}>
                              <td style={{ ...td, fontWeight: 600 }}>{client.client}</td>
                              <td style={{ ...tdN, color: T.green }}>{client.billed ? fmt$(client.billed) : "—"}</td>
                              <td style={{ ...tdN, color: T.sub }}>{client.scheduled ? fmt$(client.scheduled) : "—"}</td>
                              <td style={tdN}>{client.count}</td>
                            </tr>
                          ))}
                          {month.byClient.length === 0 && <tr><td style={{ ...td, color: T.sub }} colSpan={4}>No invoices for this month.</td></tr>}
                        </tbody>
                      </table>
                    </td>
                  </tr>
                )}
              </React.Fragment>
            ))}
          </tbody>
        </table>
      </Card>
    </div>
  );
}

function MonthlyView({ M }) {
  const chart = M.monthly.map((m) => ({ label: m.label, Collected: m.paid, Outstanding: m.outstanding, Investments: m.investment, Outflow: -m.outflow, "Projected balance": m.projBal }));
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <Card>
        <div style={{ fontWeight: 700, marginBottom: 8 }}>Collected vs outstanding vs outflows</div>
        <div style={{ height: 260 }}>
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={chart} margin={{ top: 8, right: 8, left: 8, bottom: 0 }}>
              <CartesianGrid stroke={T.line} vertical={false} />
              <XAxis dataKey="label" tick={{ fontSize: 10, fill: T.sub }} interval={1} axisLine={false} tickLine={false} />
              <YAxis tickFormatter={fmtK} tick={{ fontSize: 10, fill: T.sub }} axisLine={false} tickLine={false} width={54} />
              <Tooltip content={<ChartTip />} />
              <Legend wrapperStyle={{ fontSize: 12 }} />
              <ReferenceLine y={0} stroke={T.sub} />
              <Bar dataKey="Collected" stackId="in" fill={T.green} barSize={12} />
              <Bar dataKey="Outstanding" stackId="in" fill="#9DC7F5" barSize={12} radius={[3, 3, 0, 0]} />
              <Bar dataKey="Investments" fill={T.blue} barSize={12} radius={[3, 3, 0, 0]} />
              <Bar dataKey="Outflow" fill="#C9535A" barSize={12} radius={[0, 0, 3, 3]} />
              <Line dataKey="Projected balance" stroke={T.blue} strokeWidth={2} dot={false} />
            </ComposedChart>
          </ResponsiveContainer>
        </div>
      </Card>
      <Card style={{ padding: 0, overflow: "auto" }}>
        <table style={{ borderCollapse: "collapse", width: "100%" }}>
          <thead><tr>
            <th style={th}>Month</th><th style={thN}>Billed in</th><th style={thN}>Collected</th><th style={thN}>Outstanding</th><th style={thN}>Investments</th>
            <th style={thN}>Outflow</th><th style={thN}>Net</th><th style={thN}>Proj. balance</th><th style={thN}>Real balance</th>
            <th style={thN}>Bancos (contab.)</th><th style={thN}>Ingresos contab.</th>
          </tr></thead>
          <tbody>
            {M.monthly.map((m) => (
              <tr key={m.mk} style={{ background: m.projBal < 0 ? "#FFF3F3" : undefined }}>
                <td style={{ ...td, fontWeight: 600 }}>{m.label}</td>
                <td style={tdN}>{fmt$(m.inflow)}</td>
                <td style={{ ...tdN, color: T.green }}>{fmt$(m.paid)}</td>
                <td style={{ ...tdN, color: T.blue }}>{fmt$(m.outstanding)}</td>
                <td style={{ ...tdN, color: T.blue }}>{m.investment ? fmt$(m.investment) : "—"}</td>
                <td style={{ ...tdN, color: "#A33" }} title={m.outflowActual ? `Egresos contables (presupuesto ${fmt$(m.budgetOutflow)})` : "Presupuesto (Outflow Schedule)"}>{m.outflowActual ? "⇄ " : ""}{fmt$(m.outflow)}</td>
                <td style={{ ...tdN, color: m.net < 0 ? T.red : T.green }}>{fmt$(m.net)}</td>
                <td style={{ ...tdN, fontWeight: 700, color: m.projBal < 0 ? T.red : T.ink }}>{m.bank != null ? "⇄ " : ""}{fmt$(m.projBal)}</td>
                <td style={{ ...tdN, color: m.realBal < 0 ? T.red : T.sub }}>{fmt$(m.realBal)}</td>
                <td style={{ ...tdN, color: m.acctCash < 0 ? T.red : T.sub }}>{m.acctCash != null ? fmt$(m.acctCash) : "—"}</td>
                <td style={{ ...tdN, color: T.sub }}>{m.acctRevenue != null ? fmt$(m.acctRevenue) : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      {M.useErp && (
        <div style={{ fontSize: 12, color: T.sub }}>
          ⇄ = dato de la contabilidad: egresos contables del mes y saldo igual a los bancos de la contabilidad al cierre (ver Contabilidad (ERP)). Las demás cifras de egresos son el presupuesto.
        </div>
      )}
    </div>
  );
}

function OutflowsView({ state, setState, M }) {
  const readOnly = React.useContext(ReadOnlyContext);
  const areas = Object.keys(state.outflows);
  const esc = state.assumptions.escalation;
  const setCell = (area, mi, val) =>
    setState((s) => ({ ...s, outflows: { ...s.outflows, [area]: s.outflows[area].map((v, i) => (i === mi ? val : v)) } }));
  const totals26 = areas.map((a) => state.outflows[a].reduce((s, v) => s + v, 0));
  const colTotals = Array.from({ length: 12 }, (_, i) => areas.reduce((s, a) => s + state.outflows[a][i], 0));
  // 2027: stored table (from payroll) or, until it is calculated, 2026 × (1 + escalation).
  const has27 = Boolean(state.outflows2027);
  const row27 = (a) => (state.outflows2027?.[a] || state.outflows[a].map((v) => Math.round(v * (1 + esc)))).map((v) => Number(v) || 0);
  const totals27 = areas.map((a) => row27(a).reduce((s, v) => s + v, 0));
  const colTotals27 = Array.from({ length: 12 }, (_, i) => areas.reduce((s, a) => s + row27(a)[i], 0));
  const setCell27 = (area, mi, val) => setState((s) => {
    const base = s.outflows2027 || Object.fromEntries(Object.keys(s.outflows).map((a) => [a, s.outflows[a].map((v) => Math.round(v * (1 + s.assumptions.escalation)))]));
    return { ...s, outflows2027: { ...base, [area]: (base[area] || Array(12).fill(0)).map((v, i) => (i === mi ? val : v)) } };
  });
  const [payrollPeriod, setPayrollPeriod] = useState("2026-11");
  const [calc, setCalc] = useState({ busy: false, error: null });
  const meta = state.outflows2027Meta;
  const calculate27 = async () => {
    if (has27 && !window.confirm("¿Reemplazar la tabla 2027 actual (incluidos los cambios hechos a mano) por el cálculo desde el payroll?")) return;
    setCalc({ busy: true, error: null });
    try {
      const { data, error } = await supabase.from("payroll_lines").select("period_id,area,total,base_salary,exit_type").gte("period_id", "2026-01").lte("period_id", "2026-12").limit(5000);
      if (error) throw error;
      if (!data?.length || !data.some((l) => l.period_id === payrollPeriod)) throw new Error(`No se encontró el payroll de ${monthLabel(payrollPeriod)}. Se necesita acceso de lectura a People.`);
      const r = buildOutflows2027({ lines: data, outflows: state.outflows, payrollPeriod, growth: esc });
      setState((s) => ({
        ...s, outflows2027: r.table,
        outflows2027Meta: { payrollPeriod, growth: esc, calculatedAt: new Date().toISOString(), detail: Object.fromEntries(Object.entries(r.detail).map(([a, d]) => [a, { payroll: Math.round(d.payroll), prima: d.prima, rest: Math.round(d.rest), restMonthly: Math.round(d.restMonthly), clipped: d.clipped }])) },
      }));
      setCalc({ busy: false, error: null });
    } catch (e) { setCalc({ busy: false, error: e.message || String(e) }); }
  };
  return (
    <div>
      <div style={{ fontSize: 13, color: T.sub, marginBottom: 12 }}>
        Edit any 2026 monthly cell — everything recalculates instantly. 2027 is the table below{has27 ? "" : ` (until it is calculated from payroll: 2026 × (1 + ${pct(esc)}))`}.
      </div>
      <Card style={{ padding: 0, overflow: "auto" }}>
        <table style={{ borderCollapse: "collapse", width: "100%" }}>
          <thead><tr>
            <th style={th}>Area</th>
            {MONTHS_SHORT.map((m) => <th key={m} style={thN}>{m} '26</th>)}
            <th style={thN}>2026 total</th><th style={thN}>2027 total</th>
          </tr></thead>
          <tbody>
            {areas.map((a, ai) => (
              <tr key={a}>
                <td style={{ ...td, fontWeight: 600 }}>{a}</td>
                {state.outflows[a].map((v, mi) => (
                  <td key={mi} style={{ ...tdN, padding: 3 }}>
                    <input type="number" value={v} disabled={readOnly} onChange={(e) => setCell(a, mi, +e.target.value || 0)}
                      style={{ ...inputStyle, width: 78, textAlign: "right", fontFamily: T.mono, fontSize: 12, padding: "4px 6px", background: "#FFFDF2" }} />
                  </td>
                ))}
                <td style={{ ...tdN, fontWeight: 700 }}>{fmt$(totals26[ai])}</td>
                <td style={{ ...tdN, color: T.sub }}>{fmt$(totals27[ai])}</td>
              </tr>
            ))}
            <tr style={{ background: T.grayBg }}>
              <td style={{ ...td, fontWeight: 800 }}>Total</td>
              {colTotals.map((v, i) => <td key={i} style={{ ...tdN, fontWeight: 700 }}>{fmtK(v)}</td>)}
              <td style={{ ...tdN, fontWeight: 800 }}>{fmt$(colTotals.reduce((s, v) => s + v, 0))}</td>
              <td style={{ ...tdN, fontWeight: 800 }}>{fmt$(colTotals27.reduce((s, v) => s + v, 0))}</td>
            </tr>
          </tbody>
        </table>
      </Card>

      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-end", gap: 12, flexWrap: "wrap", margin: "24px 0 10px" }}>
        <div style={{ maxWidth: 760 }}>
          <div style={{ fontWeight: 700, fontSize: 15, color: T.ink }}>Proyección 2027</div>
          <div style={{ fontSize: 13, color: T.sub, marginTop: 4, lineHeight: 1.6 }}>
            Cada área = payroll de {monthLabel(meta?.payrollPeriod || payrollPeriod)} (People, total con Deel y novedades) + el resto de sus gastos de 2026
            (egresos 2026 del área − payroll 2026 del área, promedio mensual) aumentado {pct(meta?.growth ?? esc)} (escalación de Assumptions), y en junio y diciembre la prima semestral (un salario base por persona de ese payroll). Las celdas se pueden editar.
            {!has27 && <b> Aún no se ha calculado: se muestra 2026 × (1 + {pct(esc)}).</b>}
            {meta?.calculatedAt && <> Calculado el {new Date(meta.calculatedAt).toLocaleDateString("es-CO", { dateStyle: "medium" })}.</>}
          </div>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          {!readOnly && (
            <select value={payrollPeriod} onChange={(e) => setPayrollPeriod(e.target.value)} style={{ ...inputStyle, width: "auto" }} title="Payroll que se repite cada mes de 2027">
              {ALL_MONTHS.slice(0, 12).map((mk) => <option key={mk} value={mk}>Payroll {monthLabel(mk)}</option>)}
            </select>
          )}
          <Btn edit onClick={calculate27} disabled={calc.busy}>{calc.busy ? "Calculando…" : "Calcular 2027 desde payroll"}</Btn>
        </div>
      </div>
      {calc.error && <div style={{ color: T.red, fontSize: 13, marginBottom: 8 }}>{calc.error}</div>}
      <Card style={{ padding: 0, overflow: "auto" }}>
        <table style={{ borderCollapse: "collapse", width: "100%" }}>
          <thead><tr>
            <th style={th}>Area</th>
            {has27 && meta?.detail && <><th style={thN}>Payroll/mes</th><th style={thN}>Resto/mes</th><th style={thN}>Prima jun/dic</th></>}
            {MONTHS_SHORT.map((m) => <th key={m} style={thN}>{m} '27</th>)}
            <th style={thN}>2027 total</th>
          </tr></thead>
          <tbody>
            {areas.map((a, ai) => {
              const d = has27 ? meta?.detail?.[a] : null;
              return (
                <tr key={a}>
                  <td style={{ ...td, fontWeight: 600 }}>{a}</td>
                  {has27 && meta?.detail && <>
                    <td style={{ ...tdN, color: T.sub }}>{d ? fmt$(d.payroll) : "—"}</td>
                    <td style={{ ...tdN, color: T.sub }} title={d?.clipped ? `En 2026 el payroll del área superó sus egresos (${fmt$(d.rest)}): resto = 0` : undefined}>{d ? <>{fmt$(d.restMonthly)}{d.clipped && <span style={{ color: T.amber }}> *</span>}</> : "—"}</td>
                    <td style={{ ...tdN, color: T.sub }}>{d?.prima != null ? fmt$(d.prima) : "—"}</td>
                  </>}
                  {row27(a).map((v, mi) => (
                    <td key={mi} style={{ ...tdN, padding: 3 }}>
                      <input type="number" value={v} disabled={readOnly} onChange={(e) => setCell27(a, mi, +e.target.value || 0)}
                        style={{ ...inputStyle, width: 78, textAlign: "right", fontFamily: T.mono, fontSize: 12, padding: "4px 6px", background: has27 ? "#FFFDF2" : T.grayBg }} />
                    </td>
                  ))}
                  <td style={{ ...tdN, fontWeight: 700 }}>{fmt$(totals27[ai])}</td>
                </tr>
              );
            })}
            <tr style={{ background: T.grayBg }}>
              <td style={{ ...td, fontWeight: 800 }}>Total</td>
              {has27 && meta?.detail && <>
                <td style={{ ...tdN, fontWeight: 700 }}>{fmt$(areas.reduce((s, a) => s + (meta.detail[a]?.payroll || 0), 0))}</td>
                <td style={{ ...tdN, fontWeight: 700 }}>{fmt$(areas.reduce((s, a) => s + (meta.detail[a]?.restMonthly || 0), 0))}</td>
                <td style={{ ...tdN, fontWeight: 700 }}>{fmt$(areas.reduce((s, a) => s + (meta.detail[a]?.prima || 0), 0))}</td>
              </>}
              {colTotals27.map((v, i) => <td key={i} style={{ ...tdN, fontWeight: 700 }}>{fmtK(v)}</td>)}
              <td style={{ ...tdN, fontWeight: 800 }}>{fmt$(colTotals27.reduce((s, v) => s + v, 0))}</td>
            </tr>
          </tbody>
        </table>
      </Card>
      {has27 && meta?.detail && areas.some((a) => meta.detail[a]?.clipped) && (
        <div style={{ fontSize: 12, color: T.sub, marginTop: 8 }}>
          <span style={{ color: T.amber }}>*</span> En {areas.filter((a) => meta.detail[a]?.clipped).join(" y ")} el payroll de 2026 superó los egresos registrados del área, así que el resto de gastos queda en 0 y 2027 es solo el payroll.
        </div>
      )}
    </div>
  );
}

function DeferredView({ M }) {
  const data = ALL_MONTHS.map((mk) => ({ label: monthLabel(mk), "Recognized revenue": Math.round(M.deferred[mk]) }));
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div style={{ fontSize: 13, color: T.sub }}>
        Each invoice is spread evenly across its service period — this is the revenue you can <i>recognize</i> each month (accrual view), independent of when cash lands.
      </div>
      <Card>
        <div style={{ height: 280 }}>
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={data} margin={{ top: 8, right: 8, left: 8, bottom: 0 }}>
              <CartesianGrid stroke={T.line} vertical={false} />
              <XAxis dataKey="label" tick={{ fontSize: 10, fill: T.sub }} interval={1} axisLine={false} tickLine={false} />
              <YAxis tickFormatter={fmtK} tick={{ fontSize: 10, fill: T.sub }} axisLine={false} tickLine={false} width={54} />
              <Tooltip content={<ChartTip />} />
              <Bar dataKey="Recognized revenue" fill="#7C6FD8" radius={[3, 3, 0, 0]} barSize={16} />
            </ComposedChart>
          </ResponsiveContainer>
        </div>
      </Card>
      <Card style={{ padding: 0, overflow: "auto" }}>
        <table style={{ borderCollapse: "collapse", width: "100%" }}>
          <thead><tr><th style={th}>Month</th><th style={thN}>Recognized revenue</th></tr></thead>
          <tbody>
            {ALL_MONTHS.map((mk) => (
              <tr key={mk}><td style={td}>{monthLabel(mk)}</td><td style={tdN}>{fmt$(M.deferred[mk])}</td></tr>
            ))}
          </tbody>
        </table>
      </Card>
    </div>
  );
}

function ArAgingView({ M }) {
  const order = ["Current", "1–30", "31–60", "61–90", "90+"];
  const colors = { Current: T.gray, "1–30": T.amber, "31–60": "#D3600B", "61–90": "#C9403F", "90+": "#8F1D1D" };
  const all = order.flatMap((b) => M.buckets[b].map((v) => ({ ...v, bucket: b }))).sort((a, b) => b.daysOver - a.daysOver);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
        {order.map((b) => {
          const amt = M.buckets[b].reduce((s, v) => s + v.amt, 0);
          return <Kpi key={b} label={b === "Current" ? "Not yet due" : b + " days late"} value={fmtK(amt)} sub={M.buckets[b].length + " invoices"} color={colors[b]} />;
        })}
      </div>
      <Card style={{ padding: 0, overflow: "auto", maxHeight: "62vh" }}>
        <table style={{ borderCollapse: "collapse", width: "100%" }}>
          <thead><tr>
            <th style={th}>Client</th><th style={th}>Inv #</th><th style={th}>Invoice date</th><th style={th}>Expected pay</th>
            <th style={thN}>Amount</th><th style={thN}>Days overdue</th><th style={th}>Bucket</th>
          </tr></thead>
          <tbody>
            {all.map((v) => (
              <tr key={v.id}>
                <td style={{ ...td, fontWeight: 600 }}>{v.client}</td>
                <td style={{ ...td, fontFamily: T.mono, fontSize: 12 }}>{v.inv || "—"}</td>
                <td style={td}>{fmtD(v.idate)}</td>
                <td style={td}>{fmtD(v.edate)}</td>
                <td style={tdN}>{fmt$(v.amt)}</td>
                <td style={{ ...tdN, color: v.daysOver > 0 ? colors[v.bucket] : T.sub, fontWeight: 700 }}>{v.daysOver > 0 ? v.daysOver : "—"}</td>
                <td style={td}><span style={{ color: colors[v.bucket], fontWeight: 700, fontSize: 12 }}>{v.bucket}</span></td>
              </tr>
            ))}
            {all.length === 0 && <tr><td style={td} colSpan={7}>No open receivables. 🎉</td></tr>}
          </tbody>
        </table>
      </Card>
    </div>
  );
}

/* ============================= ACCOUNTING (ERP) ============================= */
const fmtLocal = (n) => (n == null ? "—" : Math.round(n).toLocaleString("en-US"));
const when = (isoText) => (isoText ? new Date(isoText).toLocaleString("es-CO", { dateStyle: "medium", timeStyle: "short" }) : "—");
const SourceChip = ({ m }) => {
  if (!m) return <span style={{ color: T.sub }}>—</span>;
  const label = m.source === "financials" ? `Financials${m.status === "closed" ? " · cerrado" : " · borrador"}` : SOURCE_LABELS[m.source] || m.source;
  const c = m.source === "financials" && m.status === "closed" ? T.green : m.source === "financials" ? T.amber : T.blue;
  return <span style={{ fontSize: 11, fontWeight: 600, color: c, background: T.grayBg, borderRadius: 999, padding: "2px 8px", whiteSpace: "nowrap" }}>{label}</span>;
};

function ErpInvoiceTable({ title, note, rows, columns }) {
  if (!rows.length) return null;
  return (
    <div style={{ marginTop: 14 }}>
      <div style={{ fontWeight: 650, fontSize: 13 }}>{title} <span style={{ color: T.sub, fontWeight: 500 }}>({rows.length})</span></div>
      {note && <div style={{ fontSize: 12, color: T.sub, margin: "2px 0 6px" }}>{note}</div>}
      <div style={{ overflow: "auto", maxHeight: 320, border: `1px solid ${T.line}`, borderRadius: 6 }}>
        <table style={{ borderCollapse: "collapse", width: "100%" }}>
          <thead><tr>{columns.map((c) => <th key={c.label} style={c.num ? thN : th}>{c.label}</th>)}</tr></thead>
          <tbody>{rows.map((r, i) => <tr key={r.id || r.erp_id || i}>{columns.map((c) => <td key={c.label} style={c.num ? tdN : td}>{c.value(r)}</td>)}</tr>)}</tbody>
        </table>
      </div>
    </div>
  );
}

/* ---------- Xeles (CONTPAQi) accounting documents ---------- */
const fmtMx = (n) => (n == null ? "—" : Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const docKind = (id) => DOC_KINDS.find((k) => k.id === id);
const docLine = (kind, s = {}) => {
  if (!s) return "";
  if (kind === "diario" || kind === "polizas") return `${s.entries} pólizas · ${s.lines} líneas${s.unbalanced ? ` · ${s.unbalanced} descuadradas` : ""}`;
  if (kind === "auxiliar") return `${s.leaves} cuentas · ${s.movementsInMonth ?? s.movements} mov. del mes`;
  return `${s.leaves} cuentas${Math.abs(s.trialDifference || 0) > 1 ? " · no cuadra" : ""}${s.unmapped ? ` · ${s.unmapped} sin asignar` : ""}`;
};

function DocSearch({ value, onChange, placeholder }) {
  return <input value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} style={{ padding: "6px 10px", border: `1px solid ${T.line}`, borderRadius: 6, fontSize: 13, minWidth: 220, background: T.panel, color: T.ink }} />;
}

function DocDetail({ doc, periodId, others, onClose }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [q, setQ] = useState("");
  const [open, setOpen] = useState({});
  const [onlyMonth, setOnlyMonth] = useState(true);
  const [limit, setLimit] = useState(200);
  useEffect(() => {
    let alive = true;
    setData(null); setError(null);
    loadErpDocument({ entityId: doc.entity_id, periodId: doc.period_id, kind: doc.kind })
      .then((d) => alive && setData(d?.data || {})).catch((e) => alive && setError(e.message));
    return () => { alive = false; };
  }, [doc.entity_id, doc.period_id, doc.kind, doc.uploaded_at]);
  const s = doc.summary || {};
  const needle = norm(q);
  const match = (...vals) => !needle || vals.some((v) => norm(v).includes(needle));
  const isEntries = doc.kind === "diario" || doc.kind === "polizas";
  const balanza = others.find((d) => d.kind === "balanza" || d.kind === "auxiliar");

  let body = null;
  if (error) body = <div style={{ color: T.red, fontSize: 13 }}>{error}</div>;
  else if (!data) body = <div style={{ color: T.sub, fontSize: 13 }}>Cargando…</div>;
  else if (isEntries) {
    const entries = (data.entries || []).filter((e) => (!onlyMonth || !e.date || e.date.slice(0, 7) === periodId)
      && match(e.concept, e.number, e.type, ...e.lines.flatMap((l) => [l.account, l.name, l.concept, l.ref])));
    body = (
      <>
        <div style={{ display: "flex", gap: 16, flexWrap: "wrap", fontSize: 13, margin: "4px 0 10px" }}>
          {Object.entries(s.byType || {}).map(([t, n]) => <div key={t}>{t}: <b>{n}</b></div>)}
          <div>Cargos: <b style={{ fontFamily: T.mono }}>{fmtMx(s.debit)}</b></div>
          <div>Abonos: <b style={{ fontFamily: T.mono }}>{fmtMx(s.credit)}</b></div>
          <div style={{ color: s.unbalanced ? T.red : T.green }}>{s.unbalanced ? `⚠ ${s.unbalanced} pólizas descuadradas` : "✓ Todas las pólizas cuadran"}</div>
          {s.outsideMonth > 0 && <div style={{ color: T.amber }}>{s.outsideMonth} pólizas de otros meses en el archivo</div>}
          {balanza?.summary?.debit != null && <div title="Cargos de las cuentas de detalle de la balanza o el auxiliar del mismo mes">Cargos {docKind(balanza.kind).label.toLowerCase()}: <b style={{ fontFamily: T.mono }}>{fmtMx(balanza.summary.debit)}</b>{Math.abs(balanza.summary.debit - s.debit) > 1 ? <span style={{ color: T.amber }}> (dif. {fmtMx(balanza.summary.debit - s.debit)})</span> : <span style={{ color: T.green }}> ✓</span>}</div>}
        </div>
        <div style={{ overflow: "auto", maxHeight: 520, border: `1px solid ${T.line}`, borderRadius: 6 }}>
          <table style={{ borderCollapse: "collapse", width: "100%" }}>
            <thead><tr><th style={th}>Fecha</th><th style={th}>Tipo</th><th style={th}>Número</th><th style={th}>Concepto</th><th style={thN}>Cargos</th><th style={thN}>Abonos</th><th style={th}></th></tr></thead>
            <tbody>
              {entries.slice(0, limit).map((e, i) => {
                const key = `${e.date}|${e.type}|${e.number}|${i}`;
                const off = Math.abs(e.debit - e.credit) > 0.01;
                return (
                  <React.Fragment key={key}>
                    <tr style={{ cursor: "pointer" }} onClick={() => setOpen((o) => ({ ...o, [key]: !o[key] }))}>
                      <td style={td}>{open[key] ? "▾ " : "▸ "}{fmtD(e.date)}</td><td style={td}>{e.type || "—"}</td><td style={{ ...td, fontFamily: T.mono }}>{e.number || "—"}</td>
                      <td style={{ ...td, whiteSpace: "normal", minWidth: 220 }}>{e.concept || e.lines[0]?.concept || "—"}</td>
                      <td style={tdN}>{fmtMx(e.debit)}</td><td style={tdN}>{fmtMx(e.credit)}</td>
                      <td style={{ ...td, color: off ? T.red : T.green }}>{off ? `⚠ ${fmtMx(e.debit - e.credit)}` : "✓"}</td>
                    </tr>
                    {open[key] && e.lines.map((l, j) => (
                      <tr key={j} style={{ background: T.bg }}>
                        <td style={{ ...td, paddingLeft: 26, fontFamily: T.mono, fontSize: 12 }} colSpan={2}>{l.account}</td>
                        <td style={{ ...td, fontSize: 12 }} colSpan={2}>{l.name}{l.concept && l.concept !== e.concept ? <span style={{ color: T.sub }}> · {l.concept}</span> : null}{l.ref ? <span style={{ color: T.sub }}> · ref. {l.ref}</span> : null}</td>
                        <td style={{ ...tdN, fontSize: 12 }}>{l.debit ? fmtMx(l.debit) : ""}</td><td style={{ ...tdN, fontSize: 12 }}>{l.credit ? fmtMx(l.credit) : ""}</td><td style={td}></td>
                      </tr>
                    ))}
                  </React.Fragment>
                );
              })}
              {!entries.length && <tr><td style={td} colSpan={7}>Sin pólizas con ese filtro.</td></tr>}
            </tbody>
          </table>
        </div>
        {entries.length > limit && <div style={{ marginTop: 8 }}><Btn kind="ghost" small onClick={() => setLimit((n) => n + 500)}>Mostrar más ({entries.length - limit} restantes)</Btn></div>}
      </>
    );
  } else {
    const accounts = (data.import?.accounts || []).filter((a) => match(a.code, a.name, a.group));
    const movesBy = Object.fromEntries((data.movements || []).map((a) => [a.account, a]));
    body = (
      <>
        <div style={{ display: "flex", gap: 16, flexWrap: "wrap", fontSize: 13, margin: "4px 0 10px" }}>
          <div>Cuentas: <b>{s.accounts}</b> ({s.leaves} de detalle)</div>
          {doc.kind !== "posicion" && <><div>Cargos: <b style={{ fontFamily: T.mono }}>{fmtMx(s.debit)}</b></div><div>Abonos: <b style={{ fontFamily: T.mono }}>{fmtMx(s.credit)}</b></div></>}
          <div style={{ color: Math.abs(s.trialDifference || 0) > 1 ? T.red : T.green }}>{Math.abs(s.trialDifference || 0) > 1 ? `⚠ Diferencia ${fmtMx(s.trialDifference)}` : "✓ Cuadra"}</div>
          {s.cash != null && <div>Bancos: <b style={{ fontFamily: T.mono }}>{fmtMx(s.cash)}</b> MXN</div>}
          {s.unmapped > 0 && <div style={{ color: T.amber }} title="Cuentas sin línea sugerida ni asignada: no suman en las cifras del mes. Se asignan en Board → Financials.">{s.unmapped} cuentas sin asignar</div>}
          {s.basis && doc.kind !== "posicion" && <div style={{ color: T.sub }}>Resultados: {s.basis === "ytd" ? "acumulados del año" : "del mes"}</div>}
        </div>
        <div style={{ overflow: "auto", maxHeight: 520, border: `1px solid ${T.line}`, borderRadius: 6 }}>
          <table style={{ borderCollapse: "collapse", width: "100%" }}>
            <thead><tr><th style={th}>Cuenta</th><th style={th}>Nombre</th>{doc.kind !== "posicion" && <><th style={thN}>Saldo inicial</th><th style={thN}>Cargos</th><th style={thN}>Abonos</th></>}<th style={thN}>Saldo final</th></tr></thead>
            <tbody>
              {accounts.slice(0, limit).map((a) => {
                const mv = movesBy[a.code];
                const list = mv ? mv.movements.filter((m) => !onlyMonth || m.date.slice(0, 7) === periodId) : [];
                return (
                  <React.Fragment key={a.code}>
                    <tr style={{ cursor: mv ? "pointer" : "default", fontWeight: a.leaf ? 400 : 650 }} onClick={() => mv && setOpen((o) => ({ ...o, [a.code]: !o[a.code] }))}>
                      <td style={{ ...td, fontFamily: T.mono, fontSize: 12 }}>{mv ? (open[a.code] ? "▾ " : "▸ ") : ""}{doc.kind === "posicion" ? "" : a.code}</td>
                      <td style={{ ...td, whiteSpace: "normal", minWidth: 200 }}>{a.name}{mv ? <span style={{ color: T.sub, fontSize: 12 }}> · {list.length} mov.</span> : null}</td>
                      {doc.kind !== "posicion" && <><td style={tdN}>{fmtMx(a.opening)}</td><td style={tdN}>{fmtMx(a.debit)}</td><td style={tdN}>{fmtMx(a.credit)}</td></>}
                      <td style={tdN}>{fmtMx(a.balance)}</td>
                    </tr>
                    {open[a.code] && list.map((m, j) => (
                      <tr key={j} style={{ background: T.bg }}>
                        <td style={{ ...td, paddingLeft: 26, fontSize: 12 }}>{fmtD(m.date)}</td>
                        <td style={{ ...td, fontSize: 12, whiteSpace: "normal" }}>{m.type} {m.number} · {m.concept}{m.ref ? <span style={{ color: T.sub }}> · ref. {m.ref}</span> : null}</td>
                        <td style={td}></td><td style={{ ...tdN, fontSize: 12 }}>{m.debit ? fmtMx(m.debit) : ""}</td><td style={{ ...tdN, fontSize: 12 }}>{m.credit ? fmtMx(m.credit) : ""}</td>
                        <td style={{ ...tdN, fontSize: 12, color: T.sub }}>{m.balance != null ? fmtMx(m.balance) : ""}</td>
                      </tr>
                    ))}
                  </React.Fragment>
                );
              })}
              {!accounts.length && <tr><td style={td} colSpan={6}>Sin cuentas con ese filtro.</td></tr>}
            </tbody>
          </table>
        </div>
        {accounts.length > limit && <div style={{ marginTop: 8 }}><Btn kind="ghost" small onClick={() => setLimit((n) => n + 500)}>Mostrar más ({accounts.length - limit} restantes)</Btn></div>}
      </>
    );
  }

  return (
    <div style={{ marginTop: 14, borderTop: `1px solid ${T.line}`, paddingTop: 12 }}>
      <div style={{ display: "flex", justifyContent: "space-between", gap: 10, flexWrap: "wrap", alignItems: "center", marginBottom: 6 }}>
        <div>
          <div style={{ fontWeight: 700 }}>{docKind(doc.kind).long} · {monthLabel(doc.period_id)}</div>
          <div style={{ fontSize: 12, color: T.sub }}>{doc.file} · subido por {doc.uploaded_by} el {when(doc.uploaded_at)}</div>
        </div>
        <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          {(isEntries || doc.kind === "auxiliar") && <label style={{ fontSize: 12.5, display: "flex", gap: 6, alignItems: "center" }}><input type="checkbox" checked={onlyMonth} onChange={(e) => setOnlyMonth(e.target.checked)} />Solo {monthLabel(periodId)}</label>}
          <DocSearch value={q} onChange={setQ} placeholder={isEntries ? "Buscar cuenta, concepto, número…" : "Buscar cuenta o nombre…"} />
          <Btn kind="ghost" small onClick={onClose}>Cerrar</Btn>
        </div>
      </div>
      {body}
    </div>
  );
}

function ErpDocumentsCard({ erp, currentMonth }) {
  const readOnly = React.useContext(ReadOnlyContext);
  const entityId = DOC_ENTITIES[0];
  const ent = ERP_ENTITIES.find((e) => e.id === entityId);
  const months = ALL_MONTHS.filter((mk) => mk <= currentMonth).reverse();
  const [periodId, setPeriodId] = useState(months[1] || months[0]);
  const [kind, setKind] = useState("balanza");
  const [files, setFiles] = useState([]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  const [view, setView] = useState(null);
  const inputRef = useRef(null);
  const docs = erp.docs.filter((d) => d.entity_id === entityId);
  const docOf = (mk, k) => docs.find((d) => d.period_id === mk && d.kind === k);
  const def = docKind(kind);

  const upload = async () => {
    if (!files.length) return;
    setBusy(true); setMsg(null);
    try {
      const res = await uploadErpDocument({ entityId, periodId, kind, files });
      setMsg({ ok: true, text: `${def.label} de ${monthLabel(periodId)} cargado: ${docLine(kind, res.summary)}.${res.figuresFrom ? ` Las cifras del mes salen de: ${docKind(res.figuresFrom).label}.` : ""}` });
      setFiles([]); if (inputRef.current) inputRef.current.value = "";
      await erp.reload();
      setView({ period_id: periodId, kind });
    } catch (e) { setMsg({ ok: false, text: e.message }); }
    setBusy(false);
  };
  const remove = async (d) => {
    if (!window.confirm(`¿Borrar ${docKind(d.kind).long} de ${monthLabel(d.period_id)}?`)) return;
    setBusy(true); setMsg(null);
    try { await deleteErpDocument({ entityId, periodId: d.period_id, kind: d.kind }); await erp.reload(); if (view?.period_id === d.period_id && view?.kind === d.kind) setView(null); }
    catch (e) { setMsg({ ok: false, text: e.message }); }
    setBusy(false);
  };
  const viewing = view && docOf(view.period_id, view.kind);
  const shownMonths = months.filter((mk) => mk >= "2026-01" && (docs.some((d) => d.period_id === mk) || mk >= months[Math.min(2, months.length - 1)]));
  const inputStyle = { padding: "6px 8px", border: `1px solid ${T.line}`, borderRadius: 6, fontSize: 13, background: T.panel, color: T.ink };

  return (
    <Card>
      <div style={{ fontWeight: 700, marginBottom: 6 }}>Documentos contables de {ent.short} (CONTPAQi)</div>
      <div style={{ fontSize: 13, color: T.sub, lineHeight: 1.6, maxWidth: 860 }}>
        CONTPAQi no tiene API: sube los reportes del mes exportados a Excel (.xlsx) o .csv. La <b>balanza</b>, el <b>auxiliar</b> o el <b>estado de posición financiera</b> (con el de resultados, opcional)
        dan las cifras del mes de {ent.short} en el Cashflow (en ese orden de preferencia; un mes cerrado en Financials manda). El <b>libro diario</b> y las <b>pólizas</b> quedan para consulta, con el detalle de cada póliza.
        Subir otro archivo del mismo tipo y mes lo reemplaza.
      </div>
      {erp.docsMissing ? (
        <div style={{ marginTop: 10, fontSize: 13, color: T.amber }}>Falta la tabla <code>cashflow_erp_documents</code>: un administrador debe ejecutar <code>supabase/cashflow-erp-documents.sql</code> en el SQL Editor de Supabase.</div>
      ) : (
        <>
          {!readOnly && (
            <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center", marginTop: 12 }}>
              <select value={periodId} onChange={(e) => setPeriodId(e.target.value)} style={inputStyle}>{months.map((mk) => <option key={mk} value={mk}>{monthLabel(mk)}</option>)}</select>
              <select value={kind} onChange={(e) => { setKind(e.target.value); setFiles([]); if (inputRef.current) inputRef.current.value = ""; }} style={inputStyle}>{DOC_KINDS.map((k) => <option key={k.id} value={k.id}>{k.long}</option>)}</select>
              <input ref={inputRef} type="file" accept=".xlsx,.xlsm,.csv,.tsv,.txt" multiple={Boolean(def.multi)} onChange={(e) => setFiles([...e.target.files].slice(0, def.multi ? 2 : 1))} style={{ fontSize: 13 }} />
              <Btn edit onClick={upload} disabled={busy || !files.length}>{busy ? "Procesando…" : docOf(periodId, kind) ? "Reemplazar" : "Subir"}</Btn>
            </div>
          )}
          {msg && <div style={{ marginTop: 8, fontSize: 13, color: msg.ok ? T.green : T.red }}>{msg.ok ? "✓ " : "✕ "}{msg.text}</div>}
          <div style={{ overflow: "auto", marginTop: 12 }}>
            <table style={{ borderCollapse: "collapse", width: "100%" }}>
              <thead><tr><th style={th}>Mes</th>{DOC_KINDS.map((k) => <th key={k.id} style={th}>{k.label}</th>)}<th style={th}>Cifras del mes</th></tr></thead>
              <tbody>
                {shownMonths.map((mk) => {
                  const figures = FIGURES_ORDER.find((k) => docOf(mk, k));
                  return (
                    <tr key={mk}>
                      <td style={{ ...td, fontWeight: 600 }}>{monthLabel(mk)}</td>
                      {DOC_KINDS.map((k) => {
                        const d = docOf(mk, k.id);
                        const active = view?.period_id === mk && view?.kind === k.id;
                        return (
                          <td key={k.id} style={{ ...td, whiteSpace: "normal", minWidth: 130, background: active ? T.grayBg : undefined }}>
                            {d ? (
                              <div style={{ display: "flex", gap: 6, alignItems: "flex-start" }}>
                                <button onClick={() => setView(active ? null : { period_id: mk, kind: k.id })} style={{ all: "unset", cursor: "pointer", fontSize: 12, color: T.blue }} title={d.file}>
                                  ✓ {docLine(k.id, d.summary)}
                                </button>
                                {!readOnly && <button onClick={() => remove(d)} disabled={busy} title="Borrar" style={{ all: "unset", cursor: "pointer", color: T.sub, fontSize: 12 }}>✕</button>}
                              </div>
                            ) : <span style={{ color: T.sub, fontSize: 12 }}>—</span>}
                          </td>
                        );
                      })}
                      <td style={{ ...td, fontSize: 12, color: figures ? T.green : T.sub }}>{figures ? `✓ ${docKind(figures).label}` : "—"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {viewing && <DocDetail doc={viewing} periodId={viewing.period_id} others={docs.filter((d) => d.period_id === viewing.period_id && d.kind !== viewing.kind)} onClose={() => setView(null)} />}
        </>
      )}
    </Card>
  );
}

function AccountingView({ erp, M, state, setState }) {
  const readOnly = React.useContext(ReadOnlyContext);
  const [sync, setSync] = useState(null);
  const [open, setOpen] = useState({});
  const review = useMemo(() => paymentReview(state.invoices, state.clients, erp.invoices), [state.invoices, state.clients, erp.invoices]);
  const useErp = state.assumptions.useErp !== false;
  const lastRun = erp.runs[0];
  const runSync = async () => {
    setSync({ running: true, done: 0, total: 0, log: [] });
    try {
      await runErpSync(({ done, total, entry }) => setSync((s) => ({ ...s, done, total, log: entry ? [...s.log, entry] : s.log })));
    } catch (e) { setSync((s) => ({ ...s, error: e.message })); }
    setSync((s) => ({ ...s, running: false }));
    await erp.reload();
  };
  const currentMonth = M.today.slice(0, 7);
  const months = ALL_MONTHS.filter((mk) => mk <= currentMonth);
  const byMk = Object.fromEntries(M.monthly.map((m) => [m.mk, m]));
  const acct = erp.actuals?.months || {};
  const dec25 = acct["2025-12"];
  const failed = (lastRun?.log || []).filter((x) => !x.ok);
  const entityName = (id) => ERP_ENTITIES.find((e) => e.id === id)?.short || id;
  const dateDiff = review.matched.filter((v) => v.paid && !v.erpPaid && v.erp.paidDate && v.adate && v.adate !== v.erp.paidDate);

  if (erp.missing) {
    return (
      <Card>
        <div style={{ fontWeight: 700, marginBottom: 8 }}>Contabilidad (ERP) aún no está habilitada</div>
        <div style={{ fontSize: 13, color: T.sub, lineHeight: 1.6 }}>Faltan las tablas <code>cashflow_erp_*</code> en Supabase. Un administrador debe ejecutar <code>supabase/cashflow-erp.sql</code> en el SQL Editor; después, «Sincronizar ahora» carga los datos.</div>
      </Card>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <Card>
        <div style={{ display: "flex", justifyContent: "space-between", gap: 16, flexWrap: "wrap", alignItems: "flex-start" }}>
          <div style={{ maxWidth: 720 }}>
            <div style={{ fontWeight: 700, marginBottom: 6 }}>Datos contables en el Cashflow</div>
            <div style={{ fontSize: 13, color: T.sub, lineHeight: 1.6 }}>
              Celes US desde <b>QuickBooks Online</b> y Biai desde <b>Siigo Nube</b> por API; Xeles (CONTPAQi, sin API) desde los documentos que se suben abajo (balanza, auxiliar o posición financiera) y los meses ya cargados de todas las entidades desde <b>Board → Financials</b>.
              Se sincroniza solo cada día (6:00 a. m. Colombia) y con el botón. Con la opción activa, las facturas cobradas en el ERP cuentan como pagadas,
              los meses terminados usan los egresos contables cuando incluyen la inversión capitalizada (CAPEX) y el saldo se ajusta a los bancos de la contabilidad al cierre de cada mes. Si a un mes le falta una entidad (p. ej. Xeles), se usa lo que hay de las demás y la fila lo marca con «Falta …».
            </div>
            <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13, marginTop: 10, color: T.ink }}>
              <input type="checkbox" checked={useErp} disabled={readOnly} onChange={(e) => setState((s) => ({ ...s, assumptions: { ...s.assumptions, useErp: e.target.checked } }))} />
              Usar los datos contables en la proyección
            </label>
          </div>
          <div style={{ minWidth: 240, textAlign: "right" }}>
            <Btn edit onClick={runSync} disabled={sync?.running}>{sync?.running ? `Sincronizando… ${sync.done}/${sync.total || "?"}` : "⟳ Sincronizar ahora"}</Btn>
            <div style={{ fontSize: 12, color: T.sub, marginTop: 8 }}>
              {lastRun ? <>Última: {when(lastRun.finished_at || lastRun.started_at)} · {lastRun.trigger === "daily" ? "diaria" : `manual (${lastRun.started_by})`}
                {" · "}<b style={{ color: lastRun.ok === false ? T.red : lastRun.ok ? T.green : T.amber }}>{lastRun.ok === false ? `${failed.length} con error` : lastRun.ok ? "OK" : "en curso"}</b></> : "Sin sincronizaciones todavía."}
            </div>
          </div>
        </div>
        {sync?.error && <div style={{ marginTop: 10, color: T.red, fontSize: 13 }}>{sync.error}</div>}
        {erp.error && <div style={{ marginTop: 10, color: T.red, fontSize: 13 }}>No se pudieron leer los datos contables: {erp.error}</div>}
        {(sync?.log?.length ? sync.log.filter((x) => !x.ok) : failed).map((x, i) => (
          <div key={i} style={{ marginTop: 6, fontSize: 12.5, color: T.red }}>✕ {x.step}: {x.error}</div>
        ))}
        {!sync?.running && sync?.log?.length > 0 && <div style={{ marginTop: 6, fontSize: 12.5, color: T.green }}>✓ {sync.log.filter((x) => x.ok).length} de {sync.log.length} pasos completados.</div>}
      </Card>

      <Card style={{ padding: 0, overflow: "auto" }}>
        <div style={{ padding: "14px 16px 4px", fontWeight: 700 }}>Caja y resultados por mes (USD, sin intercompañía)</div>
        <div style={{ padding: "0 16px 10px", fontSize: 12.5, color: T.sub, lineHeight: 1.6 }}>
          Egresos = costo de ventas + gastos operacionales + inversión capitalizada (variación de intangibles y PP&E). Resultados a tasa promedio y bancos a tasa de cierre de Financials (si el mes no tiene tasa, la última disponible, marcada «prov.»).
          Por entidad se usa: mes cerrado en Financials › ERP › borrador de Financials. Despliega un mes para ver cada entidad.
          {dec25?.cashUsd != null && <> Caja contable consolidada al 31-dic-2025: <b>{fmt$(dec25.cashUsd)}</b> (caja inicial en Assumptions: {fmt$(state.assumptions.opening)}).</>}
        </div>
        <table style={{ borderCollapse: "collapse", width: "100%" }}>
          <thead><tr>
            <th style={th}>Mes</th><th style={th}>Fuente</th><th style={thN}>Bancos</th><th style={thN}>Ingresos contables</th><th style={thN}>Costo + gasto</th>
            <th style={thN}>CAPEX</th><th style={thN}>Egresos</th><th style={thN}>Presupuesto</th><th style={th}>En el modelo</th>
          </tr></thead>
          <tbody>
            {months.map((mk) => {
              const a = acct[mk];
              const m = byMk[mk];
              const missingEntities = a ? ERP_ENTITIES.filter((e) => !a.entities[e.id]).map((e) => e.short) : [];
              const used = [m?.bank != null && "saldo", m?.outflowActual && "egresos"].filter(Boolean);
              return (
                <React.Fragment key={mk}>
                  <tr style={{ cursor: a ? "pointer" : "default" }} onClick={() => a && setOpen((o) => ({ ...o, [mk]: !o[mk] }))}>
                    <td style={{ ...td, fontWeight: 600 }}>{a ? (open[mk] ? "▾ " : "▸ ") : ""}{monthLabel(mk)}</td>
                    <td style={td}>{!a ? <span style={{ color: T.sub }}>Sin datos</span>
                      : a.source === "history" ? <span style={{ fontSize: 12 }}>Histórico consolidado</span>
                        : a.complete ? <span style={{ fontSize: 12 }}>3 entidades{a.provisional ? " · prov." : ""}</span>
                          : <span style={{ fontSize: 12, color: T.amber }}>Falta {missingEntities.join(", ")}</span>}</td>
                    <td style={{ ...tdN, color: a?.cashUsd < 0 ? T.red : T.ink }}>{a?.cashUsd != null ? fmt$(a.cashUsd) : "—"}</td>
                    <td style={tdN}>{a?.revenueUsd != null ? fmt$(a.revenueUsd) : "—"}</td>
                    <td style={tdN}>{a?.opsUsd != null ? fmt$(a.opsUsd) : "—"}</td>
                    <td style={tdN}>{a?.capexUsd != null ? fmt$(a.capexUsd) : a?.outflowUsd != null ? <span style={{ color: T.sub }} title="Sin balance del mes anterior para todas las entidades">n/d</span> : "—"}</td>
                    <td style={{ ...tdN, fontWeight: 700 }}>{a?.outflowUsd != null ? fmt$(a.outflowUsd) : "—"}</td>
                    <td style={{ ...tdN, color: T.sub }}>{fmt$(M.budgetByMonth[mk])}</td>
                    <td style={{ ...td, fontSize: 12, color: used.length ? T.green : T.sub }}>{used.length ? `✓ ${used.join(" y ")}${a && !a.complete ? ` (sin ${missingEntities.join(", ")})` : ""}` : mk >= currentMonth ? "mes en curso" : "—"}</td>
                  </tr>
                  {open[mk] && a && ERP_ENTITIES.map((e) => {
                    const x = a.entities[e.id];
                    return (
                      <tr key={e.id} style={{ background: T.bg }}>
                        <td style={{ ...td, paddingLeft: 26, color: T.sub }}>{e.short} <span style={{ fontSize: 11 }}>({e.currency})</span></td>
                        <td style={td}><SourceChip m={x} />{x?.syncedAt && <span style={{ fontSize: 11, color: T.sub, marginLeft: 6 }}>{when(x.syncedAt)}</span>}</td>
                        <td style={tdN} title={x && e.currency !== "USD" ? `${fmtLocal(x.cashLocal)} ${e.currency} / ${x.fxClose}` : undefined}>{x?.cashUsd != null ? fmt$(x.cashUsd) : "—"}</td>
                        <td style={tdN}>{x?.revenueUsd != null ? fmt$(x.revenueUsd) : "—"}</td>
                        <td style={tdN}>{x?.opsUsd != null ? fmt$(x.opsUsd) : "—"}</td>
                        <td style={tdN}>{x?.capexUsd != null ? fmt$(x.capexUsd) : "—"}</td>
                        <td colSpan={3} style={{ ...td, whiteSpace: "normal", fontSize: 12, color: T.sub }}>
                          {x ? [e.currency !== "USD" && x.fxAvg ? `Tasa prom. ${x.fxAvg} · cierre ${x.fxClose}${x.fxProvisional ? " (prov.)" : ""}` : null, x.missingRate ? `Falta la tasa ${e.currency}.` : null, ...x.notes].filter(Boolean).join(" ") : a.source === "history" ? "Incluido en el histórico consolidado." : "Sin datos de este mes."}
                        </td>
                      </tr>
                    );
                  })}
                </React.Fragment>
              );
            })}
          </tbody>
        </table>
      </Card>

      <ErpDocumentsCard erp={erp} currentMonth={currentMonth} />

      <Card>
        <div style={{ fontWeight: 700, marginBottom: 6 }}>Cobros de facturas</div>
        <div style={{ fontSize: 13, color: T.sub, lineHeight: 1.6 }}>
          Las facturas del Cashflow se emparejan con las del ERP por entidad (razón social Celes del cliente) y número.
          Si el ERP la tiene saldada con un pago (QuickBooks) o recibo de caja (Siigo), cuenta como pagada en esa fecha, salvo que ya se haya marcado pagada a mano.
          Xeles no tiene cobros automáticos (CONTPAQi no tiene API).
        </div>
        <div style={{ display: "flex", gap: 22, flexWrap: "wrap", margin: "12px 0 4px", fontSize: 13 }}>
          <div>Facturas ERP leídas: <b>{erp.invoices.length}</b></div>
          <div>Emparejadas: <b>{review.matched.length}</b></div>
          <div>Pagadas desde el ERP: <b style={{ color: T.green }}>{review.paidFromErp.length}</b></div>
          <div>Para revisar: <b style={{ color: T.amber }}>{review.openInErp.length + review.amountDiff.length + review.partial.length + review.paidNoDate.length}</b></div>
        </div>
        <ErpInvoiceTable title="Pagadas según el ERP" note="Marcadas como pagadas en el modelo con la fecha del ERP (no se guardan en el registro del Cashflow)." rows={review.paidFromErp}
          columns={[{ label: "Factura", value: (v) => v.inv }, { label: "Cliente", value: (v) => v.client }, { label: "Monto", num: true, value: (v) => fmt$(v.amt) }, { label: "Fecha esperada", value: (v) => fmtD(v.edate) }, { label: "Pagada (ERP)", value: (v) => fmtD(v.adate) }]} />
        <ErpInvoiceTable title="Pagadas en el Cashflow pero abiertas en el ERP" note="Falta registrar el cobro en el ERP o el pago marcado no corresponde." rows={review.openInErp}
          columns={[{ label: "Factura", value: (v) => v.inv }, { label: "Cliente", value: (v) => v.client }, { label: "Monto", num: true, value: (v) => fmt$(v.amt) }, { label: "Pagada (Cashflow)", value: (v) => fmtD(v.adate) }, { label: "Saldo en ERP", num: true, value: (v) => `${fmtLocal(v.erp.balance)} ${v.erp.currency}` }]} />
        <ErpInvoiceTable title="Abonos parciales" rows={review.partial}
          columns={[{ label: "Factura", value: (v) => v.inv }, { label: "Cliente", value: (v) => v.client }, { label: "Total ERP", num: true, value: (v) => `${fmtLocal(v.erp.total)} ${v.erp.currency}` }, { label: "Saldo ERP", num: true, value: (v) => `${fmtLocal(v.erp.balance)} ${v.erp.currency}` }]} />
        <ErpInvoiceTable title="Saldadas en el ERP sin pago o recibo" note="Probablemente anuladas con nota crédito o cruzadas en un comprobante contable: no se marcan como pagadas." rows={review.paidNoDate}
          columns={[{ label: "Factura", value: (v) => v.inv }, { label: "Cliente", value: (v) => v.client }, { label: "Monto", num: true, value: (v) => fmt$(v.amt) }]} />
        <ErpInvoiceTable title="Monto distinto al del ERP (USD)" rows={review.amountDiff}
          columns={[{ label: "Factura", value: (v) => v.inv }, { label: "Cliente", value: (v) => v.client }, { label: "Cashflow", num: true, value: (v) => fmt$(v.amt) }, { label: "ERP", num: true, value: (v) => fmt$(v.erp.total) }, { label: "Diferencia", num: true, value: (v) => fmt$(v.erp.total - v.amt) }]} />
        <ErpInvoiceTable title="Fecha de pago distinta a la del ERP" note="Se conserva la fecha marcada en el Cashflow." rows={dateDiff}
          columns={[{ label: "Factura", value: (v) => v.inv }, { label: "Cliente", value: (v) => v.client }, { label: "Cashflow", value: (v) => fmtD(v.adate) }, { label: "ERP", value: (v) => fmtD(v.erp.paidDate) }]} />
        <ErpInvoiceTable title="Facturas del ERP que no están en el Cashflow (desde 2026)" rows={review.notInCashflow}
          columns={[{ label: "Entidad", value: (e) => entityName(e.entity_id) }, { label: "Número", value: (e) => e.number }, { label: "Cliente", value: (e) => e.customer || "—" }, { label: "Fecha", value: (e) => fmtD(e.issue_date) }, { label: "Total", num: true, value: (e) => `${fmtLocal(e.total)} ${e.currency}` }, { label: "Saldo", num: true, value: (e) => fmtLocal(e.balance) }]} />
        <ErpInvoiceTable title="Facturas de Celes US y Biai con número que no aparecen en el ERP" rows={review.unmatched}
          columns={[{ label: "Factura", value: (v) => v.inv }, { label: "Cliente", value: (v) => v.client }, { label: "Monto", num: true, value: (v) => fmt$(v.amt) }, { label: "Fecha factura", value: (v) => fmtD(v.idate) }, { label: "Pagada", value: (v) => (v.paid ? fmtD(v.adate) : "No") }]} />
      </Card>
    </div>
  );
}

function AssumptionsView({ state, setState, resetAll, saved }) {
  const readOnly = React.useContext(ReadOnlyContext);
  const a = state.assumptions;
  const set = (k, v) => setState((s) => ({ ...s, assumptions: { ...s.assumptions, [k]: v } }));
  return (
    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(300px,1fr))", gap: 16, alignItems: "start" }}>
      <Card>
        <div style={{ fontWeight: 700, marginBottom: 12 }}>Model levers</div>
        <fieldset disabled={readOnly} style={{ display: "flex", flexDirection: "column", gap: 12, border: 0, margin: 0, padding: 0, minWidth: 0 }}>
          <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13, color: T.ink }}>
            <input type="checkbox" checked={a.autoToday !== false} onChange={(e) => {
              const autoToday = e.target.checked;
              setState((s) => ({
                ...s,
                assumptions: {
                  ...s.assumptions,
                  autoToday,
                  ...(autoToday ? { today: iso(new Date()) } : {}),
                },
              }));
            }} />
            Use current date automatically
          </label>
          <Field label='"As of" date (drives overdue / aging)'>
            <input type="date" style={inputStyle} value={a.today} disabled={a.autoToday !== false}
              onChange={(e) => setState((s) => ({
                ...s,
                assumptions: { ...s.assumptions, today: e.target.value, autoToday: false },
              }))} />
          </Field>
          <Field label="Opening cash balance, Jan 2026 ($)">
            <input type="number" style={inputStyle} value={a.opening} onChange={(e) => set("opening", +e.target.value || 0)} />
          </Field>
          {a.useErp !== false && <div style={{ fontSize: 12, color: T.sub, marginTop: -6 }}>With accounting data on, the opening balance only drives the months before the first month-end with bank balances in the books.</div>}
          <Field label="2027 escalation of non-payroll expenses (0.1 = 10%)">
            <input type="number" step="0.01" style={inputStyle} value={a.escalation} onChange={(e) => set("escalation", +e.target.value || 0)} />
          </Field>
          <Field label="Default payment delay for new clients (days)">
            <input type="number" style={inputStyle} value={a.defaultDelay} onChange={(e) => set("defaultDelay", +e.target.value || 30)} />
          </Field>
        </fieldset>
      </Card>
      <Card>
        <div style={{ fontWeight: 700, marginBottom: 12 }}>Data</div>
        <div style={{ fontSize: 13, color: T.sub, lineHeight: 1.6, marginBottom: 12 }}>
          {saved
            ? "Changes save automatically through the storage adapter (src/storage.js). With the Supabase backend connected, everyone on the team sees the same data — hit “Sync latest changes” before editing to pull the latest."
            : "Storage isn't available in this session — changes live in memory only and reset on reload."}
          <br />All figures were seeded from <b>Celes_CashFlow_Tracker_v3.xlsx</b>.
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <Btn edit kind="ghost" onClick={() => {
            const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
            const url = URL.createObjectURL(blob);
            const el = document.createElement("a"); el.href = url; el.download = "celes-cashflow-backup.json"; el.click();
            URL.revokeObjectURL(url);
          }}>Download backup (JSON)</Btn>
          <Btn edit kind="danger" onClick={() => { if (window.confirm("Reset everything back to the original Excel data? Your edits will be lost.")) resetAll(); }}>Reset to Excel data</Btn>
        </div>
      </Card>
      <Card>
        <div style={{ fontWeight: 700, marginBottom: 8 }}>How the model works</div>
        <ol style={{ fontSize: 13, color: T.sub, lineHeight: 1.7, paddingLeft: 18, margin: 0 }}>
          <li><b>Clients</b> hold the contract terms (ARR per year, periodicity, delay). Adding one auto-generates its invoice schedule.</li>
          <li><b>Invoices</b> are the source of truth for cash-in. Mark them paid with the real date as money lands — or let the ERP do it: invoices collected in QuickBooks/Siigo count as paid on the payment date.</li>
          <li>Cash lands on the <b>actual payment date</b> if paid, else on the <b>expected date</b> (invoice + delay).</li>
          <li><b>Outflows</b>: closed months with complete accounting data use the books (cost + expenses + capitalized investment); the rest use the Outflow Schedule. 2027 comes from its 2027 table (November payroll + rest of 2026 expenses × (1 + escalation), plus the semester bonus in June and December).</li>
          <li>At the end of each closed month with bank balances for the whole group in the books, both balances are reset to them (see <b>Contabilidad (ERP)</b>).</li>
          <li><b>Projected balance</b> assumes everything scheduled is collected; <b>Real balance</b> counts only cash already received.</li>
        </ol>
      </Card>
    </div>
  );
}

/* ============================= USERS (TEAM ACCESS) ============================= */
function SeriesATaskForm({ initial, onSave, onClose }) {
  const [task, setTask] = useState({ ...initial });
  const set = (key) => (event) => setTask((current) => ({ ...current, [key]: event.target.value }));
  const valid = task.title.trim();
  return (
    <Modal title={task.id ? "Edit Series A task" : "Add Series A task"} onClose={onClose} width={700}>
      <div className="board-task-form-grid">
        <Field label="Task"><input style={inputStyle} autoFocus value={task.title} onChange={set("title")} /></Field>
        <Field label="Owner"><input style={inputStyle} value={task.owner || ""} onChange={set("owner")} placeholder="Role or person" /></Field>
        <Field label="Due date"><input type="date" style={inputStyle} value={task.dueDate || ""} onChange={set("dueDate")} /></Field>
        <Field label="Status">
          <select style={inputStyle} value={task.status || "Open"} onChange={set("status")}>
            <option>Open</option><option>In progress</option><option>Done</option>
          </select>
        </Field>
        <Field label="Source / agreement"><input style={inputStyle} value={task.source || ""} onChange={set("source")} placeholder="e.g. IRA 5.12" /></Field>
        <Field label="Recurring obligation">
          <select style={inputStyle} value={task.recurring ? "yes" : "no"} onChange={(event) => setTask((current) => ({ ...current, recurring: event.target.value === "yes" }))}>
            <option value="no">One-time</option><option value="yes">Recurring / event-driven</option>
          </select>
        </Field>
        {task.recurring && <Field label="Due cadence"><input style={inputStyle} value={task.dueLabel || ""} onChange={set("dueLabel")} placeholder="Monthly · within 30 days" /></Field>}
        <div className="board-task-form-wide"><Field label="Details"><textarea style={{ ...inputStyle, minHeight: 100, resize: "vertical" }} value={task.details || ""} onChange={set("details")} /></Field></div>
      </div>
      <div className="board-task-form-actions">
        <Btn kind="ghost" onClick={onClose}>Cancel</Btn>
        <Btn disabled={!valid} onClick={() => onSave({ ...task, title: task.title.trim(), dueDate: task.dueDate || null })}>Save task</Btn>
      </div>
    </Modal>
  );
}

function SeriesATasksView({ editable }) {
  const [tasks, setTasks] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [filter, setFilter] = useState("Open");
  const [search, setSearch] = useState("");
  const [editing, setEditing] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [attachmentPreview, setAttachmentPreview] = useState(null);
  const uploadRef = useRef(null);
  const selectedTask = tasks.find((task) => task.id === selectedId);

  const request = async (action, payload = {}) => {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session?.access_token) throw new Error("Your session has expired. Sign in again.");
    const response = await fetch("/.netlify/functions/series-a-tasks", {
      method: "POST",
      headers: { Authorization: `Bearer ${session.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ action, ...payload }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Could not complete task action.");
    return result;
  };

  const loadTasks = async () => {
    setError(null);
    const { data: { session } } = await supabase.auth.getSession();
    if (!session?.access_token) throw new Error("Your session has expired. Sign in again.");
    const response = await fetch("/.netlify/functions/series-a-tasks?action=list", { headers: { Authorization: `Bearer ${session.access_token}` } });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Could not load Series A tasks.");
    setTasks(result.tasks || []);
    setSelectedId((current) => current && result.tasks.some((task) => task.id === current) ? current : result.tasks[0]?.id || null);
  };

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setBusy(true);
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (!session?.access_token) throw new Error("Your session has expired. Sign in again.");
        const response = await fetch("/.netlify/functions/series-a-tasks?action=list", { headers: { Authorization: `Bearer ${session.access_token}` } });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || "Could not load Series A tasks.");
        if (!cancelled) {
          setTasks(result.tasks || []);
          setSelectedId(result.tasks?.[0]?.id || null);
        }
      } catch (err) {
        if (!cancelled) setError(err.message || "Could not load Series A tasks.");
      } finally {
        if (!cancelled) setBusy(false);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  const filteredTasks = tasks
    .filter((task) => filter === "All" || (filter === "Recurring" ? task.recurring : task.status === filter))
    .filter((task) => `${task.title} ${task.owner} ${task.source} ${task.details}`.toLowerCase().includes(search.toLowerCase()))
    .sort((a, b) => (a.dueDate || "9999-12-31").localeCompare(b.dueDate || "9999-12-31"));

  const saveTask = async (task) => {
    setBusy(true);
    setError(null);
    try {
      const result = await request("save-task", { task });
      setTasks((current) => {
        const exists = current.some((item) => item.id === result.task.id);
        return exists ? current.map((item) => item.id === result.task.id ? result.task : item) : [...current, result.task];
      });
      setSelectedId(result.task.id);
      setEditing(null);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const updateStatus = async (status) => {
    if (!selectedTask) return;
    setBusy(true);
    try {
      const result = await request("save-task", { task: { ...selectedTask, status } });
      setTasks((current) => current.map((task) => task.id === result.task.id ? result.task : task));
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const addAttachment = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || !selectedTask) return;
    setBusy(true);
    setError(null);
    try {
      const upload = await request("create-upload", { taskId: selectedTask.id, fileName: file.name, contentType: file.type, fileSize: file.size });
      const response = await fetch(upload.uploadUrl, {
        method: "PUT",
        headers: { "Content-Type": file.type || "application/octet-stream", "x-upsert": "false" },
        body: file,
      });
      if (!response.ok) {
        const result = await response.json().catch(() => null);
        throw new Error(result?.message || result?.error || `Secure file upload failed (${response.status}).`);
      }
      const result = await request("add-attachment", { taskId: selectedTask.id, attachment: { path: upload.path, name: file.name, contentType: file.type || "application/octet-stream", size: file.size } });
      setTasks((current) => current.map((task) => task.id === result.task.id ? result.task : task));
    } catch (err) {
      setError(err.message || "Could not attach file.");
    } finally {
      setBusy(false);
    }
  };

  const openAttachment = async (attachment) => {
    setBusy(true);
    setError(null);
    try {
      const result = await request("open-attachment", { taskId: selectedTask.id, attachmentId: attachment.id });
      setAttachmentPreview({ ...attachment, url: result.url });
    } catch (err) {
      setError(err.message || "Could not open attachment.");
    } finally {
      setBusy(false);
    }
  };

  const removeAttachment = async (attachment) => {
    if (!window.confirm(`Remove ${attachment.name}?`)) return;
    setBusy(true);
    try {
      const result = await request("remove-attachment", { taskId: selectedTask.id, attachmentId: attachment.id });
      setTasks((current) => current.map((task) => task.id === result.task.id ? result.task : task));
      if (attachmentPreview?.id === attachment.id) setAttachmentPreview(null);
    } catch (err) {
      setError(err.message || "Could not remove attachment.");
    } finally {
      setBusy(false);
    }
  };

  const deleteTask = async () => {
    if (!selectedTask || !window.confirm(`Delete task “${selectedTask.title}” and its attachments?`)) return;
    setBusy(true);
    try {
      await request("delete-task", { taskId: selectedTask.id });
      setTasks((current) => current.filter((task) => task.id !== selectedTask.id));
      setSelectedId(null);
      setAttachmentPreview(null);
    } catch (err) {
      setError(err.message || "Could not delete task.");
    } finally {
      setBusy(false);
    }
  };

  const formatDue = (task) => task.dueDate ? new Date(`${task.dueDate}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : task.dueLabel || "No due date";

  return (
    <section className="board-tasks">
      <div className="board-docs-heading">
        <div>
          <div className="board-eyebrow">BOARD · SERIES A</div>
          <h1>Series A Tasks</h1>
          <p>Post-closing follow-ups from Celes_Series_A_Closing_Record.</p>
        </div>
        {editable && <button className="board-task-add" onClick={() => setEditing({ title: "", owner: "", dueDate: "", dueLabel: "", source: "", details: "", status: "Open", recurring: false, attachments: [] })}>+ Add task</button>}
      </div>

      <div className="board-task-note">Working checklist based on the closing record; confirm legal and tax interpretations with counsel.</div>
      {error && <div className="board-doc-error" role="alert">{error}</div>}

      <div className="board-task-toolbar">
        <label className="board-doc-search board-task-search">
          <span className="sr-only">Search tasks</span>
          <input type="search" placeholder="Search tasks, owners or sources" value={search} onChange={(event) => setSearch(event.target.value)} />
        </label>
        <div className="board-task-filters" aria-label="Filter tasks">
          {["Open", "In progress", "Recurring", "Done", "All"].map((value) => (
            <button key={value} className={filter === value ? "is-active" : ""} onClick={() => setFilter(value)}>{value}</button>
          ))}
        </div>
      </div>

      <div className="board-tasks-layout">
        <div className="board-task-list" aria-label="Series A tasks">
          <div className="board-doc-list-meta">{filteredTasks.length} TASKS</div>
          {busy && !tasks.length ? <div className="board-doc-empty">Loading tasks…</div> : filteredTasks.length ? filteredTasks.map((task) => (
            <button key={task.id} className={`board-task-row${selectedId === task.id ? " is-selected" : ""}`} onClick={() => { setSelectedId(task.id); setAttachmentPreview(null); }}>
              <span className={`board-task-status-dot status-${task.status.toLowerCase().replaceAll(" ", "-")}`} />
              <span className="board-task-row-main">
                <span className="board-task-row-title">{task.title}</span>
                <span className="board-task-row-meta">{task.owner || "Unassigned"} · {formatDue(task)}</span>
              </span>
              {task.recurring && <span className="board-task-recurring">↻</span>}
            </button>
          )) : <div className="board-doc-empty">No tasks match this view.</div>}
        </div>

        <div className="board-task-detail">
          {selectedTask ? (
            <>
              <div className="board-task-detail-header">
                <div>
                  <div className="board-eyebrow">{selectedTask.recurring ? "RECURRING OBLIGATION" : selectedTask.dueDate ? "POST-CLOSING FOLLOW-UP" : "SERIES A TASK"}</div>
                  <h2>{selectedTask.title}</h2>
                </div>
                {editable && (
                  <div className="board-task-detail-actions">
                    <button onClick={() => setEditing({ ...selectedTask })}>Edit</button>
                    <button className="is-danger" onClick={deleteTask} disabled={busy}>Delete</button>
                  </div>
                )}
              </div>
              <div className="board-task-facts">
                <div><span>OWNER</span><b>{selectedTask.owner || "Unassigned"}</b></div>
                <div><span>DUE</span><b>{formatDue(selectedTask)}</b></div>
                <div><span>SOURCE</span><b>{selectedTask.source || "—"}</b></div>
                <div><span>STATUS</span><select value={selectedTask.status} disabled={busy || !editable} onChange={(event) => updateStatus(event.target.value)}><option>Open</option><option>In progress</option><option>Done</option></select></div>
              </div>
              <div className="board-task-details-text">{selectedTask.details}</div>

              <div className="board-task-attachments-header">
                <div><h3>Attachments</h3><span>{selectedTask.attachments?.length || 0} files</span></div>
                {editable && <input ref={uploadRef} type="file" className="sr-only" accept=".pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.csv,.txt,.png,.jpg,.jpeg,.gif,.webp" onChange={addAttachment} />}
                {editable && <button className="board-task-add-file" disabled={busy} onClick={() => uploadRef.current?.click()}>+ Attach files</button>}
              </div>
              <div className="board-task-attachments">
                {selectedTask.attachments?.length ? selectedTask.attachments.map((attachment) => (
                  <div className="board-task-attachment" key={attachment.id}>
                    <span className="board-pdf-icon">{attachment.contentType?.includes("pdf") ? "PDF" : "FILE"}</span>
                    <button className="board-task-attachment-name" onClick={() => openAttachment(attachment)}>{attachment.name}</button>
                    <span className="board-task-file-size">{(attachment.size / (1024 * 1024)).toFixed(2)} MB</span>
                    {editable && <button className="board-task-remove-file" title="Remove attachment" aria-label={`Remove ${attachment.name}`} disabled={busy} onClick={() => removeAttachment(attachment)}>×</button>}
                  </div>
                )) : <div className="board-task-no-files">No files attached to this task.</div>}
              </div>

              {attachmentPreview && (
                <div className="board-task-attachment-preview">
                  <div className="board-doc-viewer-header">
                    <div className="board-doc-viewer-title">{attachmentPreview.name}</div>
                    <button onClick={() => setAttachmentPreview(null)}>Close preview</button>
                  </div>
                  {attachmentPreview.contentType?.includes("pdf") ? (
                    <PdfReader key={attachmentPreview.id} url={attachmentPreview.url} title={attachmentPreview.name} />
                  ) : attachmentPreview.contentType?.startsWith("image/") ? (
                    <img src={attachmentPreview.url} alt={attachmentPreview.name} />
                  ) : (
                    <div className="board-doc-placeholder">Preview is unavailable for this file type. <a href={attachmentPreview.url} target="_blank" rel="noreferrer">Open file</a></div>
                  )}
                </div>
              )}
            </>
          ) : (
            <div className="board-doc-placeholder">Select a task to view its follow-up details.</div>
          )}
        </div>
      </div>
      {editing && <SeriesATaskForm initial={editing} onClose={() => setEditing(null)} onSave={saveTask} />}
    </section>
  );
}

function BoardWorkspace({ editable }) {
  const [section, setSection] = useState("legal-series-a");
  const [entitiesOpen, setEntitiesOpen] = useState(true);
  const [consolidatedOpen, setConsolidatedOpen] = useState(true);
  const [documents, setDocuments] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [search, setSearch] = useState("");
  const [previewUrl, setPreviewUrl] = useState(null);
  const [loadingList, setLoadingList] = useState(true);
  const [loadingDocument, setLoadingDocument] = useState(false);
  const [error, setError] = useState(null);
  const selectedDocument = documents.find((document) => document.id === selectedId);
  const visibleDocuments = documents.filter((document) => document.name.toLowerCase().includes(search.toLowerCase()));
  const entitySections = [
    { id: "entity-celes-us", label: "Celes (US)" },
    { id: "entity-biai-colombia", label: "Biai (Colombia)" },
    { id: "entity-xeles-mexico", label: "Xeles (Mexico)" },
    { id: "entity-celes-chile", label: "Celes (Chile)" },
  ];
  const selectedEntity = entitySections.find((entity) => entity.id === section);
  const consolidatedSections = [
    { id: "consolidated-financials", label: "Financials", text: "Estados financieros consolidados de las entidades del grupo." },
    { id: "consolidated-kpis", label: "KPIs", text: "Indicadores clave consolidados del negocio." },
  ];
  const selectedConsolidated = consolidatedSections.find((item) => item.id === section);

  useEffect(() => {
    if (section !== "legal-series-a") return undefined;
    let cancelled = false;
    const loadDocuments = async () => {
      setLoadingList(true);
      setError(null);
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (!session?.access_token) throw new Error("Inicia sesión para consultar los documentos.");
        const response = await fetch("/.netlify/functions/series-a-documents?action=list", {
          headers: { Authorization: `Bearer ${session.access_token}` },
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || "No se pudo cargar la lista de documentos.");
        if (!cancelled) {
          setDocuments(result.documents || []);
          setSelectedId((current) => current || result.documents?.[0]?.id || null);
        }
      } catch (err) {
        if (!cancelled) setError(err.message || "No se pudo cargar la lista de documentos.");
      } finally {
        if (!cancelled) setLoadingList(false);
      }
    };
    loadDocuments();
    return () => { cancelled = true; };
  }, [section]);

  useEffect(() => {
    if (section !== "legal-series-a" || !selectedId) return undefined;
    let cancelled = false;
    const loadDocument = async () => {
      setLoadingDocument(true);
      setPreviewUrl(null);
      setError(null);
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (!session?.access_token) throw new Error("Tu sesión expiró. Vuelve a iniciar sesión.");
        const response = await fetch(`/.netlify/functions/series-a-documents?documentId=${encodeURIComponent(selectedId)}`, {
          headers: { Authorization: `Bearer ${session.access_token}` },
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || "No se pudo abrir el documento.");
        if (!cancelled) setPreviewUrl(result.url);
      } catch (err) {
        if (!cancelled) setError(err.message || "No se pudo abrir el documento.");
      } finally {
        if (!cancelled) setLoadingDocument(false);
      }
    };
    loadDocument();
    return () => { cancelled = true; };
  }, [section, selectedId]);

  return (
    <section className="board-workspace">
      <aside className="board-section-nav" aria-label="Secciones de Board">
        <div className="board-section-nav-title">BOARD</div>
        <button className={`board-section-link${section === "legal-series-a" ? " is-active" : ""}`} aria-current={section === "legal-series-a" ? "page" : undefined} onClick={() => setSection("legal-series-a")}>
          <span className="board-section-icon" aria-hidden="true">▤</span> Legal Docs Series A
        </button>
        <button className={`board-section-link${section === "series-a-tasks" ? " is-active" : ""}`} aria-current={section === "series-a-tasks" ? "page" : undefined} onClick={() => setSection("series-a-tasks")}>
          <span className="board-section-icon" aria-hidden="true">☑</span> Series A Tasks
        </button>
        <button className="board-section-link board-section-parent" aria-expanded={entitiesOpen} onClick={() => setEntitiesOpen((open) => !open)}>
          <span className="board-section-icon" aria-hidden="true">⌂</span> Local entities <span className="board-section-chevron">{entitiesOpen ? "▾" : "▸"}</span>
        </button>
        {entitiesOpen && (
          <div className="board-entity-links">
            {entitySections.map((entity) => (
              <button key={entity.id} className={`board-section-link board-entity-link${section === entity.id ? " is-active" : ""}`} aria-current={section === entity.id ? "page" : undefined} onClick={() => setSection(entity.id)}>
                {entity.label}
              </button>
            ))}
          </div>
        )}
        <button className="board-section-link board-section-parent" aria-expanded={consolidatedOpen} onClick={() => setConsolidatedOpen((open) => !open)}>
          <span className="board-section-icon" aria-hidden="true">▥</span> Consolidated Data <span className="board-section-chevron">{consolidatedOpen ? "▾" : "▸"}</span>
        </button>
        {consolidatedOpen && (
          <div className="board-entity-links">
            {consolidatedSections.map((item) => (
              <button key={item.id} className={`board-section-link board-entity-link${section === item.id ? " is-active" : ""}`} aria-current={section === item.id ? "page" : undefined} onClick={() => setSection(item.id)}>
                {item.label}
              </button>
            ))}
          </div>
        )}
        <button className={`board-section-link${section === "cap-table" ? " is-active" : ""}`} aria-current={section === "cap-table" ? "page" : undefined} onClick={() => setSection("cap-table")}>
          <span className="board-section-icon" aria-hidden="true">◔</span> Cap Table
        </button>
        <button className={`board-section-link${section === "esop" ? " is-active" : ""}`} aria-current={section === "esop" ? "page" : undefined} onClick={() => setSection("esop")}>
          <span className="board-section-icon" aria-hidden="true">◑</span> ESOP
        </button>
      </aside>

      <div className="board-section-content">
        {section === "legal-series-a" ? (
          <div className="board-docs">
            <div className="board-docs-heading">
              <div>
                <div className="board-eyebrow">BOARD · DOCUMENT ROOM</div>
                <h1>Legal Docs Series A</h1>
                <p>Documentos legales de Series A y societarios de Celes.</p>
              </div>
              <div className="board-doc-count">{documents.length} documentos</div>
            </div>

            {error && <div className="board-doc-error" role="alert">{error}</div>}

            <div className="board-docs-layout">
              <aside className="board-doc-list" aria-label="Documentos legales">
                <label className="board-doc-search">
                  <span className="sr-only">Buscar documentos</span>
                  <input type="search" placeholder="Buscar documentos" value={search} onChange={(event) => setSearch(event.target.value)} />
                </label>
                <div className="board-doc-list-meta">SERIES A · SOCIETARIOS</div>
                {loadingList ? (
                  <div className="board-doc-empty">Cargando documentos…</div>
                ) : visibleDocuments.length ? visibleDocuments.map((document) => (
                  <button key={document.id} className={`board-doc-item${selectedId === document.id ? " is-selected" : ""}`} onClick={() => setSelectedId(document.id)}>
                    <span className="board-pdf-icon" aria-hidden="true">PDF</span>
                    <span className="board-doc-name">{document.name}</span>
                  </button>
                )) : (
                  <div className="board-doc-empty">No hay documentos que coincidan con la búsqueda.</div>
                )}
                <div className="board-doc-private">Acceso interno · archivos privados</div>
              </aside>

              <div className="board-doc-viewer">
                {selectedDocument ? (
                  <>
                    <div className="board-doc-viewer-header">
                      <div className="board-doc-viewer-title" title={selectedDocument.name}>{selectedDocument.name}</div>
                      <div className="board-doc-viewer-state">{loadingDocument ? "Abriendo…" : previewUrl ? "Vista protegida" : ""}</div>
                    </div>
                    {previewUrl ? (
                      <PdfReader key={selectedId} url={previewUrl} title={selectedDocument.name} />
                    ) : (
                      <div className="board-doc-placeholder">{loadingDocument ? "Preparando vista previa segura…" : error ? "No se pudo cargar la vista previa." : "Selecciona un documento para leerlo aquí."}</div>
                    )}
                  </>
                ) : (
                  <div className="board-doc-placeholder">Selecciona un documento para leerlo aquí.</div>
                )}
              </div>
            </div>
          </div>
        ) : section === "series-a-tasks" ? (
          <SeriesATasksView editable={editable} />
        ) : section === "cap-table" ? (
          <CapTableView editable={editable} />
        ) : section === "esop" ? (
          <EsopBoardView editable={editable} />
        ) : section === "consolidated-financials" ? (
          <FinancialsTool editable={editable} />
        ) : section === "consolidated-kpis" ? (
          <KpisView />
        ) : selectedEntity ? (
          <LocalEntityView key={selectedEntity.id} entityId={selectedEntity.id.replace(/^entity-/, "")} label={selectedEntity.label} editable={editable} />
        ) : selectedConsolidated ? (
          <section className="board-section-placeholder">
            <div className="board-eyebrow">BOARD · CONSOLIDATED DATA</div>
            <h1>{selectedConsolidated.label}</h1>
            <p>{selectedConsolidated.text}</p>
            <div className="board-empty-state">No hay contenido en esta sección todavía.</div>
          </section>
        ) : (
          <section className="board-section-placeholder">
            <div className="board-eyebrow">BOARD · {selectedEntity ? "LOCAL ENTITIES" : "SERIES A"}</div>
            <h1>{selectedEntity?.label || "Series A Tasks"}</h1>
            <p>{selectedEntity ? `Espacio de trabajo para documentos y tareas de ${selectedEntity.label}.` : "Seguimiento de tareas y pendientes de la ronda Series A."}</p>
            <div className="board-empty-state">No hay contenido en esta sección todavía.</div>
          </section>
        )}
      </div>
    </section>
  );
}

/* ============================= SEED → STATE ============================= */
function buildInitialState() {
  const todayReal = iso(new Date());
  return {
    assumptions: { today: todayReal, autoToday: true, opening: 820000, escalation: 0.1, defaultDelay: 30 },
    clients: SEED.clients.map((c) => ({ ...c, delay: c.delay || 30 })),
    investments: [],
    /* drop $0 rows caused by #NUM! formula errors in the original Excel */
    invoices: SEED.invoices.filter((v) => v.amt > 0).map((v) => ({ ...v, id: nid(), auto: false })),
    outflows: JSON.parse(JSON.stringify(SEED.outflows)),
  };
}

/* ============================= NAV ============================= */
const NAV = [
  { id: "dashboard", label: "Dashboard", icon: "◧" },
  { id: "reports", label: "Reports", icon: "▧" },
  { id: "investments", label: "Investment", icon: "$" },
  { id: "clients", label: "Master Clients", icon: "▤" },
  { id: "invoices", label: "Invoice Schedule", icon: "☰" },
  { id: "weekly", label: "Weekly Cash Flow", icon: "▥" },
  { id: "monthly", label: "Monthly Summary", icon: "▦" },
  { id: "outflows", label: "Outflow Schedule", icon: "▽" },
  { id: "deferred", label: "Deferred Income", icon: "◔" },
  { id: "aging", label: "AR Aging", icon: "◷" },
  { id: "accounting", label: "Contabilidad (ERP)", icon: "⇄" },
  { id: "assumptions", label: "Assumptions", icon: "⚙" },
];

/* ============================= APP ============================= */
export default function App() {
  const member = useMember();
  const cashflowEditable = canEdit(member, "cashflow");
  const [state, setState] = useState(buildInitialState);
  const [module, setModule] = useState("home");
  const [view, setView] = useState("dashboard");
  const [loaded, setLoaded] = useState(false);
  const [saved, setSaved] = useState(false);
  const saveTimer = useRef(null);

  /* load persisted state — backend lives in src/storage.js (swap it there) */
  const loadShared = async () => {
    try {
      const s = await loadState();
      if (s && s.clients && s.invoices) {
        const autoToday = s.assumptions?.autoToday !== false;
        setState({
          ...s,
          investments: s.investments || [],
          assumptions: {
            ...s.assumptions,
            autoToday,
            ...(autoToday ? { today: iso(new Date()) } : {}),
          },
        });
        setSaved(true);
        return true;
      }
    } catch (e) { /* first run */ }
    return false;
  };
  useEffect(() => {
    if (!canView(member, "cashflow")) return;
    (async () => { await loadShared(); setLoaded(true); })();
  }, []);

  /* autosave (debounced) — only for members who can edit Cashflow */
  useEffect(() => {
    if (!loaded || !cashflowEditable) return;
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(async () => {
      try {
        await saveState(state);
        setSaved(true);
      } catch (e) { setSaved(false); }
    }, 800);
    return () => clearTimeout(saveTimer.current);
  }, [state, loaded, cashflowEditable]);

  useEffect(() => {
    if (!loaded || state.assumptions.autoToday === false) return;
    const now = new Date();
    const midnight = new Date(now);
    midnight.setHours(24, 0, 0, 0);
    const timer = setTimeout(() => {
      const today = iso(new Date());
      setState((s) => s.assumptions.autoToday && s.assumptions.today !== today
        ? { ...s, assumptions: { ...s.assumptions, today } }
        : s);
    }, midnight.getTime() - now.getTime() + 50);
    return () => clearTimeout(timer);
  }, [loaded, state.assumptions.autoToday, state.assumptions.today]);

  const resetAll = async () => {
    if (!cashflowEditable) return;
    try { await clearState(); } catch (e) {}
    setState(buildInitialState());
  };

  // Views receive this instead of setState, so view-only members cannot change data.
  const editState = cashflowEditable ? setState : () => {};

  // Accounting actuals (QuickBooks, Siigo, Financials) synced by the Netlify functions; read-only here.
  const erpData = useErpData(canView(member, "cashflow"));
  const erpModel = useMemo(() => (erpData.actuals ? { actuals: erpData.actuals, invoices: erpData.invoices } : null), [erpData.actuals, erpData.invoices]);
  const M = useModel(state, erpModel);

  const badges = {
    invoices: M.kpi.overdueCount ? { n: M.kpi.overdueCount, c: T.red } : null,
    aging: M.kpi.overdueCount ? { n: M.kpi.overdueCount, c: T.red } : null,
  };

  const titles = {
    dashboard: "Cash Flow Dashboard", reports: "Reports", investments: "Investment", clients: "Master Clients", invoices: "Invoice Schedule",
    weekly: "Weekly Cash Flow", monthly: "Monthly Summary", outflows: "Outflow Schedule — Operating Budget",
    deferred: "Deferred Income", aging: "Accounts Receivable Aging", accounting: "Contabilidad (ERP)", assumptions: "Assumptions & Settings",
  };

  const moduleCards = [
    { id: "cashflow", name: "Cashflow", description: "Proyección de caja, facturación, inversiones y reportes.", icon: "↗", color: "#2A5AF4" },
    { id: "board", name: "Board", description: "Legal Docs Series A, tareas y entidades locales.", icon: "▦", color: "#2A5AF4" },
    { id: "people", name: "People", description: "Nómina mes a mes, cálculo de la próxima nómina y reportes del equipo.", icon: "◉", color: "#2A5AF4" },
  ].filter((item) => canView(member, item.id));
  // Mis solicitudes: every collaborator linked to their People record (and every Empleado).
  const [selfLinked, setSelfLinked] = useState(false);
  useEffect(() => {
    supabase.rpc("self_employee_id").then(({ data }) => setSelfLinked(Boolean(data)));
  }, []);
  if (selfLinked || member?.role === "empleado") {
    moduleCards.push({ id: "self", name: "Mis solicitudes", description: "Tus stock options: vesting, solicitud de compra con formato firmado y estado de tus solicitudes.", icon: "✎", color: "#2A5AF4", own: true });
  }
  // Administración lives in the profile menu (top right), only for Super Admin.
  const hasAccess = (id) => id === "admin" ? isSuperAdmin(member) : moduleCards.some((item) => item.id === id);
  const openAdmin = () => setModule("admin");

  if (module !== "cashflow" || !hasAccess("cashflow")) {
    const constructionModule = moduleCards.find((item) => item.id === module);
    return (
      <div style={{ minHeight: "100vh", background: "#FFFFFF", color: "#0F172A", fontFamily: "Geist,ui-sans-serif,system-ui,-apple-system,'Segoe UI',sans-serif" }}>
        <header style={{ height: 76, display: "flex", alignItems: "center", justifyContent: "space-between", padding: "0 5.5%", borderBottom: "1px solid #E8EBF1", background: "rgba(255,255,255,.94)" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
            <img src="/celes-logo.png" alt="Celes Technologies" style={{ display: "block", width: 96, height: 43, objectFit: "contain", objectPosition: "left center" }} />
            <span style={{ width: 1, height: 26, background: "#E8EBF1" }} />
            <span style={{ color: "#647084", fontSize: 13, fontWeight: 500 }}>Workspace</span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
            {(constructionModule || (module === "admin" && hasAccess("admin"))) && <button onClick={() => setModule("home")} style={{ display: "inline-flex", alignItems: "center", gap: 8, border: "1px solid #D5DBE6", background: "#FFFFFF", borderRadius: 999, padding: "10px 16px", color: "#0F172A", fontSize: 13, fontWeight: 600, cursor: "pointer" }}>← <span>Módulos</span></button>}
            <UserMenu onAdmin={openAdmin} />
          </div>
        </header>
        <main style={{ maxWidth: module === "people" ? 1440 : 1160, margin: "0 auto", padding: "72px 32px 64px" }}>
          {module === "board" && hasAccess("board") ? (
            <BoardWorkspace editable={canEdit(member, "board")} />
          ) : module === "self" && hasAccess("self") ? (
            <SelfServiceWorkspace />
          ) : module === "people" && hasAccess("people") ? (
            <PeopleWorkspace editable={canEdit(member, "people")} />
          ) : module === "admin" && hasAccess("admin") ? (
            <AdminWorkspace />
          ) : constructionModule ? (
            <section style={{ minHeight: 390, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", textAlign: "center" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 9, marginBottom: 22, color: "#647084", fontSize: 11, fontWeight: 650, textTransform: "uppercase" }}>
                <span style={{ width: 8, height: 8, borderRadius: "50%", background: "#159B76" }} /> CELES WORKSPACE
              </div>
              <h1 style={{ margin: 0, color: "#0F172A", fontSize: 52, lineHeight: 1.08, fontWeight: 650 }}>{constructionModule.name}</h1>
              <div style={{ width: 46, height: 3, margin: "24px 0 18px", borderRadius: 3, background: "#2A5AF4" }} />
              <div style={{ color: "#596579", fontSize: 17 }}>En construcción</div>
            </section>
          ) : (
            <>
              <div style={{ maxWidth: 780, margin: "0 auto 54px", textAlign: "center" }}>
                <div style={{ display: "inline-flex", alignItems: "center", gap: 9, marginBottom: 22, color: "#647084", fontSize: 11, fontWeight: 650, textTransform: "uppercase" }}>
                  <span style={{ width: 8, height: 8, borderRadius: "50%", background: "#159B76" }} /> PLATAFORMA DE OPERACIONES CELES
                </div>
                <h1 style={{ margin: 0, color: "#0F172A", fontSize: 52, lineHeight: 1.08, fontWeight: 650 }}>Un espacio para cada parte de <span style={{ color: "#2A5AF4" }}>Celes.</span></h1>
                <p style={{ maxWidth: 620, margin: "18px auto 0", color: "#596579", fontSize: 16, lineHeight: 1.65 }}>Entra a tus herramientas de trabajo desde un solo lugar.</p>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 16, color: "#647084", fontSize: 11, fontWeight: 650, textTransform: "uppercase" }}>
                <span style={{ width: 8, height: 8, borderRadius: "50%", background: "#2A5AF4" }} /> MÓDULOS
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(260px,1fr))", gap: 16 }}>
                {!moduleCards.length && (
                  <div style={{ color: "#596579", fontSize: 14 }}>Aún no tienes módulos asignados. Pide acceso a un Super Admin.</div>
                )}
                {moduleCards.map((item) => (
                  <button key={item.id} onClick={() => setModule(item.id)}
                    style={{ minHeight: 208, display: "flex", flexDirection: "column", alignItems: "stretch", padding: 22, textAlign: "left", background: "#FFFFFF", border: "1px solid #DDE2EA", borderRadius: 10, color: "#0F172A", cursor: "pointer", boxShadow: "0 3px 12px rgba(15,23,42,.035)" }}>
                    <span style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 28 }}>
                      <span style={{ display: "inline-flex", width: 42, height: 42, alignItems: "center", justifyContent: "center", borderRadius: 10, background: "#EEF3FF", color: item.color, fontSize: 20, fontWeight: 650 }}>{item.icon}</span>
                      <span style={{ color: item.id === "cashflow" ? "#2A5AF4" : "#8A94A5", fontSize: 20 }} aria-hidden="true">↗</span>
                    </span>
                    <span style={{ display: "block", fontSize: 21, fontWeight: 650 }}>{item.name}</span>
                    <span style={{ display: "block", marginTop: 8, color: "#596579", fontSize: 13, lineHeight: 1.55 }}>{item.description}</span>
                    <span style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: "auto", paddingTop: 18 }}>
                      <span style={{ color: "#2A5AF4", fontSize: 12, fontWeight: 600 }}>
                        {item.own ? "Abrir" : !canEdit(member, item.id) ? "Abrir · Solo lectura" : "Abrir módulo"}
                      </span>
                    </span>
                  </button>
                ))}
              </div>
            </>
          )}
        </main>
      </div>
    );
  }

  return (
    <div className="cashflow-shell" style={{ display: "flex", minHeight: "100vh", background: T.bg, color: T.ink, fontFamily: "Geist,ui-sans-serif,system-ui,-apple-system,'Segoe UI',sans-serif" }}>
      {/* Sidebar */}
      <div className="cashflow-sidebar" style={{ width: 232, minWidth: 232, background: T.side, borderRight: `1px solid ${T.line}`, display: "flex", flexDirection: "column", position: "sticky", top: 0, height: "100vh" }}>
        <div className="cashflow-sidebar-header" style={{ padding: "18px 18px 16px", borderBottom: `1px solid ${T.line}` }}>
          <img src="/celes-logo.png" alt="Celes Technologies" style={{ display: "block", width: 104, height: 43, objectFit: "contain", objectPosition: "left center" }} />
          <div style={{ color: T.sideInk, fontSize: 11, marginTop: 2 }}>Cash Flow Command Center</div>
          <button onClick={() => setModule("home")} style={{ marginTop: 13, padding: 0, border: 0, background: "transparent", color: T.blue, fontSize: 12, fontWeight: 600, cursor: "pointer" }}>← Módulos</button>
        </div>
        <div className="cashflow-nav" style={{ padding: "10px 8px", flex: 1, overflowY: "auto" }}>
          {NAV.map((n) => (
            <button key={n.id} onClick={() => setView(n.id)}
              style={{
                display: "flex", alignItems: "center", gap: 10, width: "100%", textAlign: "left",
                background: view === n.id ? T.sideActive : "transparent", border: "none",
                borderLeft: view === n.id ? `3px solid ${T.blue}` : "3px solid transparent",
                color: view === n.id ? T.blue : T.sideInk, padding: "10px 12px", borderRadius: 6,
                fontSize: 13, fontWeight: view === n.id ? 650 : 500, cursor: "pointer", marginBottom: 3,
              }}>
              <span style={{ width: 16, textAlign: "center", opacity: 0.85 }}>{n.icon}</span>
              <span style={{ flex: 1 }}>{n.label}</span>
              {badges[n.id] && (
                <span style={{ background: badges[n.id].c, color: "#fff", fontSize: 10, fontWeight: 700, borderRadius: 999, padding: "1px 7px" }}>{badges[n.id].n}</span>
              )}
            </button>
          ))}
        </div>
        <div className="cashflow-sidebar-footer" style={{ padding: "13px 16px", borderTop: `1px solid ${T.line}`, fontSize: 11, color: T.sideInk }}>
          <div>As of <b style={{ color: T.ink }}>{fmtD(M.today)}</b></div>
          <div style={{ marginTop: 5, color: saved ? T.green : T.sub }}>{!cashflowEditable ? "◐ View only — shared data" : saved ? "● Synced — shared data" : "○ Not syncing (in-memory)"}</div>
          {M.useErp && M.lastAnchor && <div style={{ marginTop: 5 }} title="Saldo ajustado a los bancos de la contabilidad">⇄ Bancos contables a {monthLabel(M.lastAnchor)}</div>}
          <button onClick={() => { loadShared(); erpData.reload(); }}
            style={{ marginTop: 9, width: "100%", background: "#FFFFFF", border: `1px solid ${T.line}`, color: T.ink, borderRadius: 6, padding: "7px 8px", fontSize: 11.5, fontWeight: 600, cursor: "pointer" }}>
            ⟳ Sync latest changes
          </button>
        </div>
      </div>

      {/* Main */}
      <div className="cashflow-main" style={{ flex: 1, padding: "26px 30px", minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 22, paddingBottom: 16, borderBottom: `1px solid ${T.line}`, flexWrap: "wrap", gap: 8 }}>
          <div style={{ fontSize: 22, fontWeight: 650, letterSpacing: 0, color: T.ink }}>{titles[view]}</div>
          <div style={{ display: "flex", alignItems: "center", gap: 16, marginLeft: "auto" }}>
          <div style={{ fontSize: 12.5, color: T.sub, fontFamily: T.mono }}>
            Balance today ≈ <b style={{ color: M.kpi.minWeek && M.weeks.find(w => w.ws <= M.today && w.we >= M.today)?.projBal < 0 ? T.red : T.ink }}>
              {fmtK(M.weeks.find((w) => w.ws <= M.today && w.we >= M.today)?.projBal ?? state.assumptions.opening)}
            </b> · Overdue {fmtK(M.kpi.overdueAmt)}
          </div>
          <UserMenu onAdmin={openAdmin} />
          </div>
        </div>
        {!cashflowEditable && (
          <div role="status" style={{ marginBottom: 18, padding: "10px 14px", borderRadius: 8, background: T.blueBg, color: T.blue, fontSize: 13, fontWeight: 600 }}>
            Solo lectura: puedes consultar Cashflow, pero tus cambios no se guardan.
          </div>
        )}
        <ReadOnlyContext.Provider value={!cashflowEditable}>
          {view === "dashboard" && <DashboardView M={M} A={state.assumptions} go={setView} />}
          {view === "reports" && <ReportsView M={M} />}
          {view === "investments" && <InvestmentsView state={state} setState={editState} today={M.today} />}
          {view === "clients" && <ClientsView state={state} setState={editState} M={M} />}
          {view === "invoices" && <InvoicesView state={state} setState={editState} M={M} />}
          {view === "weekly" && <WeeklyView M={M} />}
          {view === "monthly" && <MonthlyView M={M} />}
          {view === "outflows" && <OutflowsView state={state} setState={editState} M={M} />}
          {view === "deferred" && <DeferredView M={M} />}
          {view === "aging" && <ArAgingView M={M} />}
          {view === "accounting" && <AccountingView erp={erpData} M={M} state={state} setState={editState} />}
          {view === "assumptions" && <AssumptionsView state={state} setState={editState} resetAll={resetAll} saved={saved} />}
        </ReadOnlyContext.Provider>
      </div>
    </div>
  );
}
