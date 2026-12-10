// Read-only tools of the assistant (netlify/functions/assistant.mjs), grouped by module.
// A member only gets the tools of the modules they can see (moduleAccess), and each tool checks access again before
// it runs. Data is read with the member's own Supabase session, so the same row-level security as the app applies;
// the only exception is the Series A tasks record, which (as in series-a-tasks.cjs) is read with the service role
// after checking Board access.

import { computeModel, ALL_MONTHS } from "../../src/cashflowModel.js";
import { buildActuals, ERP_ENTITIES } from "../../src/erpActuals.js";
import { buildModel, buildProjectedTax, PL_LINES, PL_SUBTOTALS, BS_LINES, TAX_RATES, sumPl } from "../../src/consolidationEngine.js";
import { buildMrrSeries, ENTITIES as MRR_ENTITIES } from "../../src/mrr.js";
import seriesADocuments from "../functions/series-a-documents.cjs";

const r2 = (n) => (n == null || !Number.isFinite(Number(n)) ? null : Math.round(Number(n) * 100) / 100);
const MONTH = /^\d{4}-\d{2}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const str = (v, max = 120) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const norm = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const month = (v) => (typeof v === "string" && MONTH.test(v) ? v : null);

/** Today in Colombia (YYYY-MM-DD), the date the app uses when «today» is automatic. */
export const todayBogota = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Bogota" }).format(new Date());

export class ToolError extends Error {}

/** PostgREST reads with the member's session (row-level security applies). */
export function makeUserDb(supabaseUrl, anonKey, authorization) {
  const headers = { apikey: anonKey, Authorization: authorization };
  return {
    async select(table, params = {}) {
      const url = new URL(`${supabaseUrl}/rest/v1/${table}`);
      url.search = new URLSearchParams({ select: "*", ...params }).toString();
      const response = await fetch(url, { headers });
      if (!response.ok) throw new ToolError(`No se pudo leer ${table} (${response.status}).`);
      return response.json();
    },
    async rpc(name, args = {}) {
      const response = await fetch(`${supabaseUrl}/rest/v1/rpc/${name}`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(args),
      });
      if (!response.ok) throw new ToolError(`No se pudo consultar ${name} (${response.status}).`);
      return response.json();
    },
  };
}

/* ---------------- shared loaders (memoized per request) ---------------- */

function makeLoaders(ctx) {
  const memo = new Map();
  const once = (key, load) => {
    if (!memo.has(key)) memo.set(key, load());
    return memo.get(key);
  };
  return {
    /** Cashflow state as the app loads it (src/App.jsx loadShared). */
    cashflowState: () => once("state", async () => {
      const rows = await ctx.userDb.select("app_state", { select: "data", id: "eq.celes-cashflow-v1", limit: "1" });
      const s = rows[0]?.data;
      if (!s?.clients || !s?.invoices) return null;
      const autoToday = s.assumptions?.autoToday !== false;
      return {
        ...s,
        investments: s.investments || [],
        assumptions: { ...s.assumptions, autoToday, ...(autoToday ? { today: todayBogota() } : {}) },
      };
    }),
    erp: () => once("erp", async () => {
      const [rows, fx, invoices] = await Promise.all([
        ctx.userDb.select("cashflow_erp_months", { period_id: "gte.2025-12" }),
        ctx.userDb.select("cashflow_erp_fx"),
        ctx.userDb.select("cashflow_erp_invoices"),
      ]);
      return { actuals: rows.length ? buildActuals({ rows, fx }) : null, invoices };
    }),
    model: () => once("model", async () => {
      const [state, erp] = await Promise.all([ctx.load.cashflowState(), ctx.load.erp()]);
      if (!state) throw new ToolError("No hay datos de Cashflow guardados.");
      return { state, M: computeModel(state, erp.actuals ? erp : null) };
    }),
    consolidation: () => once("consolidation", async () => {
      const [entities, periods, entries] = await Promise.all([
        ctx.userDb.select("consolidation_entities", { order: "sort_order" }),
        ctx.userDb.select("consolidation_periods", { order: "id" }),
        ctx.userDb.select("consolidation_entries"),
      ]);
      return { entities, periods, entries, model: buildModel({ periods, entries, entities }) };
    }),
  };
}

/* ---------------- Cashflow ---------------- */

const invoiceRow = (v) => ({
  cliente: v.client, factura: v.inv || null, periodo: `${v.ps} a ${v.pe}`, emitida: v.idate, vence: v.edate,
  fechaCaja: v.cash, monto: r2(v.amt), estado: v.status, pagada: Boolean(v.paid), fechaPago: v.adate || null,
  pagoDesdeContabilidad: Boolean(v.erpPaid),
});

const monthRow = (m) => ({
  mes: m.mk, ingresosProyectados: r2(m.inflow), cobrado: r2(m.paid), porCobrar: r2(m.outstanding),
  inversion: r2(m.investment), egresos: r2(m.outflow), egresosPresupuesto: r2(m.budgetOutflow),
  egresosDeContabilidad: m.outflowActual, neto: r2(m.net), saldoProyectado: r2(m.projBal), saldoReal: r2(m.realBal),
  saldoBancosContabilidad: r2(m.bank), ingresoContable: r2(m.acctRevenue),
});

const weekLabel = (w) => (w ? { semana: w.wk, desde: w.ws, hasta: w.we, saldoProyectado: r2(w.projBal), saldoReal: r2(w.realBal) } : null);

const cashflowTools = [
  {
    name: "cashflow_resumen",
    description: "Resumen del flujo de caja (USD): fecha de hoy del modelo, saldos proyectados a fin de 2026 y 2027, runway (primera semana con saldo negativo o fecha estimada), cartera vencida y por vencer, tasa de cobro, DSO, clientes activos, concentración por cliente y egresos totales. Úsala para preguntas generales de caja.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
    async run(_input, ctx) {
      const { M } = await ctx.load.model();
      const k = M.kpi;
      const current = M.monthly.find((m) => m.mk === M.today.slice(0, 7));
      return {
        moneda: "USD",
        hoy: M.today,
        usaCifrasContables: M.useErp,
        ultimoMesConSaldoDeBancos: M.lastAnchor,
        mesActual: current ? monthRow(current) : null,
        saldoProyectadoFin2026: r2(k.end26),
        saldoProyectadoFin2027: r2(k.end27),
        runway: k.zeroWeek
          ? { semanaConSaldoNegativo: weekLabel(k.zeroWeek), semanaConSaldoRealNegativo: weekLabel(k.zeroWeekReal) }
          : { sinSaldoNegativoHasta: "2027-12-31", estimacion: k.runwayEst ? { fechaSinCaja: k.runwayEst.date, meses: r2(k.runwayEst.months), quemaMensual2027: r2(k.runwayEst.burn), saldoFin2027: r2(k.runwayEst.endBal) } : null },
        semanaDeSaldoMinimo: weekLabel(k.minWeek),
        facturadoTotal: r2(k.total), cobradoTotal: r2(k.paidTot), porCobrarTotal: r2(k.outstanding),
        vencido: { monto: r2(k.overdueAmt), facturas: k.overdueCount },
        porVencer30Dias: { monto: r2(k.dueSoonAmt), facturas: k.dueSoonCount },
        facturado2026: r2(k.billed26), cobrado2026: r2(k.collected26), tasaCobro2026: r2(k.collectionRate26),
        facturado2027: r2(k.billed27), egresos2026: r2(k.out26), egresos2027: r2(k.out27), netoFacturadoMenosEgresos2026: r2(k.net26),
        dsoDias: r2(k.dso), clientesActivos: k.activeClients,
        topClientes: k.topClients.slice(0, 8).map(([cliente, monto]) => ({ cliente, facturado: r2(monto), participacion: k.total ? r2(monto / k.total) : null })),
      };
    },
  },
  {
    name: "cashflow_mensual",
    description: "Flujo de caja mes a mes (enero 2026 a diciembre 2027, USD): ingresos proyectados, cobrado, inversión, egresos (presupuesto o contables), neto, saldo proyectado y real, saldo de bancos en contabilidad.",
    input_schema: {
      type: "object",
      properties: {
        desde: { type: "string", description: "Mes inicial YYYY-MM (opcional)" },
        hasta: { type: "string", description: "Mes final YYYY-MM (opcional)" },
      },
      additionalProperties: false,
    },
    async run(input, ctx) {
      const { M } = await ctx.load.model();
      const from = month(input.desde) || ALL_MONTHS[0];
      const to = month(input.hasta) || ALL_MONTHS[ALL_MONTHS.length - 1];
      return { moneda: "USD", hoy: M.today, meses: M.monthly.filter((m) => m.mk >= from && m.mk <= to).map(monthRow) };
    },
  },
  {
    name: "cashflow_facturas",
    description: "Facturas del Invoice Schedule (USD) con su estado (Paid, Overdue, Due Soon, Issued, Scheduled). Filtra por cliente, estado y rango de fecha de caja. Devuelve totales y hasta 80 facturas.",
    input_schema: {
      type: "object",
      properties: {
        cliente: { type: "string", description: "Parte del nombre del cliente (opcional)" },
        estado: { type: "string", enum: ["Paid", "Overdue", "Due Soon", "Issued", "Scheduled", "Unpaid"], description: "Unpaid = todas las no pagadas" },
        desde: { type: "string", description: "Fecha de caja inicial YYYY-MM-DD (opcional)" },
        hasta: { type: "string", description: "Fecha de caja final YYYY-MM-DD (opcional)" },
      },
      additionalProperties: false,
    },
    async run(input, ctx) {
      const { M } = await ctx.load.model();
      const client = norm(str(input.cliente));
      const status = str(input.estado, 20);
      const from = DATE.test(input.desde || "") ? input.desde : null;
      const to = DATE.test(input.hasta || "") ? input.hasta : null;
      const list = M.withStatus
        .filter((v) => (!client || norm(v.client).includes(client))
          && (!status || (status === "Unpaid" ? !v.paid : v.status === status))
          && (!from || v.cash >= from) && (!to || v.cash <= to))
        .sort((a, b) => a.cash.localeCompare(b.cash));
      return {
        moneda: "USD", hoy: M.today, cantidad: list.length, total: r2(list.reduce((s, v) => s + v.amt, 0)),
        totalPagado: r2(list.filter((v) => v.paid).reduce((s, v) => s + v.amt, 0)),
        facturas: list.slice(0, 80).map(invoiceRow),
        truncado: list.length > 80,
      };
    },
  },
  {
    name: "cashflow_clientes",
    description: "Master Clients: clientes con país, razón social de Celes y del cliente, periodicidad de facturación, fechas de contrato, ARR por año de contrato (USD), días de pago y si está activo.",
    input_schema: {
      type: "object",
      properties: { solo_activos: { type: "boolean", description: "Solo clientes activos" } },
      additionalProperties: false,
    },
    async run(input, ctx) {
      const { state } = await ctx.load.model();
      return {
        moneda: "USD",
        clientes: state.clients
          .filter((c) => !input.solo_activos || c.active)
          .map((c) => ({ cliente: c.name, pais: c.country, razonCeles: c.razonCeles, razonCliente: c.razonCliente, periodicidad: c.periodicity, inicio: c.start, fin: c.end || null, arrAnio1: r2(c.arr1), arrAnio2: r2(c.arr2), arrAnio3: r2(c.arr3), diasPago: c.delay, activo: Boolean(c.active) })),
      };
    },
  },
  {
    name: "cashflow_egresos",
    description: "Outflow Schedule: presupuesto de egresos por área y mes de 2026 y la Proyección 2027 (USD), y los egresos usados por el modelo cada mes (contables en meses cerrados).",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
    async run(_input, ctx) {
      const { state, M } = await ctx.load.model();
      const esc = state.assumptions.escalation;
      const areas = Object.keys(state.outflows).map((a) => {
        const y26 = state.outflows[a].map((v) => r2(v || 0));
        const y27 = state.outflows2027?.[a] ? state.outflows2027[a].map((v) => r2(Number(v) || 0)) : state.outflows[a].map((v) => r2((v || 0) * (1 + esc)));
        return { area: a, meses2026: y26, total2026: r2(y26.reduce((s, v) => s + v, 0)), meses2027: y27, total2027: r2(y27.reduce((s, v) => s + v, 0)) };
      });
      return {
        moneda: "USD", nota: "meses2026 y meses2027 van de enero a diciembre.",
        proyeccion2027: state.outflows2027 ? "tabla Proyección 2027" : `2026 × (1 + ${esc})`,
        areas,
        egresosDelModeloPorMes: M.monthly.map((m) => ({ mes: m.mk, egresos: r2(m.outflow), presupuesto: r2(m.budgetOutflow), deContabilidad: m.outflowActual })),
      };
    },
  },
  {
    name: "cashflow_cartera",
    description: "AR Aging: facturas emitidas no pagadas agrupadas por días de vencimiento (Current, 1–30, 31–60, 61–90, 90+), USD.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
    async run(_input, ctx) {
      const { M } = await ctx.load.model();
      return {
        moneda: "USD", hoy: M.today,
        rangos: Object.entries(M.buckets).map(([rango, list]) => ({
          rango, total: r2(list.reduce((s, v) => s + v.amt, 0)), cantidad: list.length,
          facturas: list.slice(0, 40).map((v) => ({ cliente: v.client, factura: v.inv || null, monto: r2(v.amt), vence: v.edate, diasVencida: v.daysOver })),
        })),
      };
    },
  },
  {
    name: "cashflow_inversiones",
    description: "Investment: inversiones de capital registradas en el Cashflow (fecha, monto USD y detalle).",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
    async run(_input, ctx) {
      const { state } = await ctx.load.model();
      return { moneda: "USD", inversiones: state.investments.map((v) => ({ ...v, amount: r2(v.amount) })) };
    },
  },
  {
    name: "cashflow_contabilidad",
    description: "Contabilidad (ERP): cifras reales por mes en USD del grupo y por entidad (Celes US, Biai, Xeles, Celes SPA Chile): efectivo en bancos al cierre, ingresos, egresos operativos e inversión capitalizada, con su fuente (QuickBooks, Siigo, Financials o archivo CONTPAQi).",
    input_schema: {
      type: "object",
      properties: {
        desde: { type: "string", description: "Mes inicial YYYY-MM (opcional)" },
        hasta: { type: "string", description: "Mes final YYYY-MM (opcional)" },
      },
      additionalProperties: false,
    },
    async run(input, ctx) {
      const { actuals } = await ctx.load.erp();
      if (!actuals) return { meses: [], nota: "No hay cifras contables sincronizadas." };
      const from = month(input.desde) || "0000-00";
      const to = month(input.hasta) || "9999-99";
      return {
        moneda: "USD",
        meses: Object.values(actuals.months).filter((m) => m.mk >= from && m.mk <= to).map((m) => ({
          mes: m.mk, fuente: m.source, completo: m.complete, entidadesFaltantes: m.missing || [],
          efectivoUsd: r2(m.cashUsd), ingresosUsd: r2(m.revenueUsd), egresosOperativosUsd: r2(m.opsUsd), inversionCapitalizadaUsd: r2(m.capexUsd), egresosUsd: r2(m.outflowUsd),
          porEntidad: ERP_ENTITIES.map((e) => {
            const x = m.entities?.[e.id];
            return x ? { entidad: e.short, fuente: x.source, estado: x.status, moneda: x.currency, efectivoUsd: r2(x.cashUsd), ingresosUsd: r2(x.revenueUsd), egresosOperativosUsd: r2(x.opsUsd), notas: x.notes } : { entidad: e.short, sinDatos: true };
          }),
        })),
      };
    },
  },
];

/* ---------------- Board ---------------- */

const plOut = (lines) => {
  if (!lines) return null;
  const out = Object.fromEntries(PL_LINES.map((l) => [l.label, r2(lines[l.key])]));
  for (const s of Object.values(PL_SUBTOTALS)) out[s.label] = r2(sumPl(lines, s.keys));
  return out;
};

const boardTools = [
  {
    name: "board_tareas_serie_a",
    description: "Series A Tasks de Board: obligaciones posteriores al cierre de la Serie A con fecha límite, responsable, fuente contractual, detalle, estado y adjuntos.",
    input_schema: {
      type: "object",
      properties: { estado: { type: "string", description: "Filtra por estado, p. ej. Open o Done (opcional)" } },
      additionalProperties: false,
    },
    async run(input, ctx) {
      const rows = await ctx.serviceDb.select("app_state", { select: "data", id: "eq.board-series-a-tasks", limit: "1" });
      const tasks = rows[0]?.data?.tasks || [];
      const status = norm(str(input.estado, 30));
      const list = tasks.filter((t) => !status || norm(t.status) === status);
      return {
        hoy: todayBogota(), cantidad: list.length,
        tareas: list.map((t) => ({ titulo: t.title, vence: t.dueDate || null, plazo: t.dueLabel || null, responsable: t.owner, fuente: t.source, detalle: t.details, estado: t.status, recurrente: Boolean(t.recurring), adjuntos: (t.attachments || []).map((a) => a.name) })),
      };
    },
  },
  {
    name: "board_documentos_legales",
    description: "Lista de los documentos legales firmados de la Serie A disponibles en Board (solo nombres; el contenido de los PDF no está disponible para el asistente).",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
    async run() {
      return { documentos: (seriesADocuments.documents || []).map((d) => d.name) };
    },
  },
  {
    name: "board_cap_table",
    description: "Cap Table de Board: accionistas, clase de acción, número de acciones y porcentaje de participación.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
    async run(_input, ctx) {
      const [rows, meta] = await Promise.all([
        ctx.userDb.select("board_cap_table", { order: "sort_order" }),
        ctx.userDb.select("board_cap_table_meta", { select: "updated_at", id: "eq.1" }),
      ]);
      const total = rows.reduce((s, r) => s + Number(r.shares || 0), 0);
      const byClass = {};
      rows.forEach((r) => { byClass[r.share_class] = (byClass[r.share_class] || 0) + Number(r.shares || 0); });
      return {
        actualizado: meta[0]?.updated_at || null, totalAcciones: total,
        porClase: Object.entries(byClass).map(([clase, acciones]) => ({ clase, acciones, participacion: total ? r2(acciones / total) : null })),
        accionistas: rows.map((r) => ({ accionista: r.holder, clase: r.share_class, acciones: Number(r.shares || 0), participacion: total ? Math.round((Number(r.shares || 0) / total) * 10000) / 10000 : null, notas: r.notes || null })),
      };
    },
  },
  {
    name: "board_financials",
    description: "Financials consolidado (Board) de un mes, en USD: estado de resultados del mes y acumulado del año, resultado por entidad, balance consolidado y advertencias. Sin periodo devuelve el último mes cargado. También lista los meses disponibles y si están cerrados.",
    input_schema: {
      type: "object",
      properties: { periodo: { type: "string", description: "Mes YYYY-MM (opcional)" } },
      additionalProperties: false,
    },
    async run(input, ctx) {
      const { periods, entities, model } = await ctx.load.consolidation();
      if (!periods.length) return { periodos: [], nota: "No hay meses cargados en Financials." };
      const pid = month(input.periodo) && periods.some((p) => p.id === input.periodo) ? input.periodo : periods[periods.length - 1].id;
      const pl = model.consolidatedMonth(pid);
      const bs = model.consolidatedBalance(pid);
      const year = pid.slice(0, 4);
      const ytdLines = Object.fromEntries(PL_LINES.map((l) => [l.key, 0]));
      for (const p of periods.filter((x) => x.id.startsWith(year) && x.id <= pid)) {
        const m = model.consolidatedMonth(p.id);
        if (m) for (const l of PL_LINES) ytdLines[l.key] += Number(m.lines[l.key] || 0);
      }
      const name = (id) => entities.find((e) => e.id === id)?.name || id;
      const tax = buildProjectedTax(model).month(pid);
      return {
        moneda: "USD",
        periodos: periods.map((p) => ({ mes: p.id, estado: p.status === "closed" ? "cerrado" : "borrador" })),
        periodo: pid,
        resultadosDelMes: pl ? { fuente: pl.source === "history" ? "histórico importado" : "calculado", lineas: plOut(pl.lines), resultadoPorEntidad: Object.fromEntries(Object.entries(pl.byEntity || {}).map(([k, v]) => [name(k), r2(v)])) } : null,
        resultadosAcumuladosDelAnio: plOut(ytdLines),
        impuestoRentaProyectado: {
          nota: "Proyección fuera de la contabilidad (no es el impuesto registrado): cada entidad con la tasa de su país sobre su utilidad antes de impuestos acumulada del año, sin compensar pérdidas entre entidades.",
          impuestoDelMes: r2(tax.total),
          utilidadNetaDelMesConImpuestoProyectado: pl ? r2(sumPl(pl.lines, ["revenue", "cost_of_sales", "opex", "other_income"]) - tax.total) : null,
          porEntidad: Object.fromEntries(Object.entries(tax.byEntity).map(([k, v]) => [name(k), { tasa: TAX_RATES[k]?.rate, utilidadAntesImpuestosAcumulada: v.pretaxYtd, impuestoAcumulado: v.taxYtd, impuestoDelMes: v.tax }])),
        },
        balance: bs ? {
          lineas: Object.fromEntries(BS_LINES.map((l) => [l.label, r2(bs.total[l.key])])),
          totalActivos: r2(bs.totals.assets), totalPasivosYPatrimonio: r2(bs.totals.liabilities_equity), diferencia: r2(bs.totals.difference),
          advertencias: bs.warnings,
        } : null,
      };
    },
  },
  {
    name: "board_financials_serie",
    description: "Serie mensual del Financials consolidado (USD): ingresos, costo de ventas, gastos operacionales, utilidad neta y efectivo al cierre por mes.",
    input_schema: {
      type: "object",
      properties: {
        desde: { type: "string", description: "Mes inicial YYYY-MM (opcional)" },
        hasta: { type: "string", description: "Mes final YYYY-MM (opcional)" },
      },
      additionalProperties: false,
    },
    async run(input, ctx) {
      const { periods, model } = await ctx.load.consolidation();
      const from = month(input.desde) || "0000-00";
      const to = month(input.hasta) || "9999-99";
      return {
        moneda: "USD",
        meses: periods.filter((p) => p.id >= from && p.id <= to).map((p) => {
          const pl = model.consolidatedMonth(p.id);
          const bs = model.consolidatedBalance(p.id);
          return { mes: p.id, estado: p.status === "closed" ? "cerrado" : "borrador", ingresos: r2(pl?.lines.revenue), costoVentas: r2(pl?.lines.cost_of_sales), gastosOperacionales: r2(pl?.lines.opex), utilidadNeta: r2(pl?.net), efectivo: r2(bs?.total.cash) };
        }),
      };
    },
  },
  {
    name: "board_kpis_mrr",
    description: "KPIs de Board: MRR y ARR contractual por mes (USD) y por entidad (Celes, BIAI, Xeles, Celes SPA Chile), con los clientes del último mes. El histórico viene del archivo de devengo; los meses siguientes, del Master Clients del Cashflow (solo si el usuario también tiene acceso a Cashflow).",
    input_schema: {
      type: "object",
      properties: {
        desde: { type: "string", description: "Mes inicial YYYY-MM (opcional)" },
        hasta: { type: "string", description: "Mes final YYYY-MM (opcional; por defecto el último mes cerrado)" },
      },
      additionalProperties: false,
    },
    async run(input, ctx) {
      // Same as Board → KPIs: the master clients are read with the member's session (null without Cashflow access).
      const state = ctx.access.cashflow ? await ctx.load.cashflowState().catch(() => null) : null;
      const d = new Date(`${todayBogota()}T12:00:00Z`); d.setUTCDate(0);
      const lastClosed = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
      const to = month(input.hasta) || lastClosed;
      const from = month(input.desde) || "0000-00";
      const series = buildMrrSeries(state?.clients || null, to).filter((r) => r.id >= from);
      const last = series[series.length - 1];
      return {
        moneda: "USD", incluyeMasterClients: Boolean(state?.clients),
        meses: series.map((r) => ({ mes: r.id, fuente: r.source === "file" ? "archivo" : "master clients", mrr: r2(r.mrr), arr: r2(r.mrr * 12), porEntidad: Object.fromEntries(MRR_ENTITIES.map((e) => [e.label, r2(r.byEntity[e.id])])) })),
        clientesUltimoMes: last ? last.clients.sort((a, b) => b.mrr - a.mrr).map((c) => ({ cliente: c.client, entidad: c.entity, pais: c.country, mrr: r2(c.mrr) })) : [],
      };
    },
  },
  {
    name: "board_esop",
    description: "ESOP en Board: configuración del pool de opciones y cada grant (titular, unidades, fechas de vesting, cliff, expiración, estado, firmado, precio de ejercicio, unidades compradas y en proceso).",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
    async run(_input, ctx) {
      const data = await ctx.userDb.rpc("esop_overview");
      if (!data) return { nota: "Sin datos de ESOP." };
      return data;
    },
  },
  {
    name: "board_documentos_entidades",
    description: "Documentos cargados en Board por entidad local (Celes US, Biai Colombia, Xeles México, Celes Chile y grupo): nombre, categoría, carpeta y fecha. Solo nombres, no contenido.",
    input_schema: {
      type: "object",
      properties: { entidad: { type: "string", enum: ["celes-us", "biai-colombia", "xeles-mexico", "celes-chile", "group"] } },
      additionalProperties: false,
    },
    async run(input, ctx) {
      const params = { select: "entity,category,folder,name,updated_at", order: "entity,category,name" };
      if (input.entidad) params.entity = `eq.${input.entidad}`;
      const rows = await ctx.userDb.select("board_entity_documents", params);
      return { cantidad: rows.length, documentos: rows.slice(0, 200).map((r) => ({ entidad: r.entity, categoria: r.category, carpeta: r.folder, nombre: r.name, actualizado: r.updated_at })) };
    },
  },
  {
    name: "board_documentos_xeles",
    description: "Documentos Xeles (Board → Financials → Entidades → Xeles): documentos contables CONTPAQi cargados por mes (balanza, auxiliar, posición financiera, pólizas) con su resumen de totales.",
    input_schema: {
      type: "object",
      properties: { periodo: { type: "string", description: "Mes YYYY-MM (opcional)" } },
      additionalProperties: false,
    },
    async run(input, ctx) {
      const params = { select: "entity_id,period_id,kind,file,summary,uploaded_at", order: "period_id.desc,kind" };
      if (month(input.periodo)) params.period_id = `eq.${input.periodo}`;
      const rows = await ctx.userDb.select("cashflow_erp_documents", params);
      return { documentos: rows.slice(0, 60).map((r) => ({ entidad: r.entity_id, mes: r.period_id, tipo: r.kind, archivo: r.file, resumen: r.summary, cargado: r.uploaded_at })) };
    },
  },
];

/* ---------------- registry ---------------- */

export const MODULE_TOOLS = { cashflow: cashflowTools, board: boardTools };
export const MODULE_NAMES = { cashflow: "Cashflow", board: "Board" };

/** Tools a member can use: only those of the modules they can see. */
export function toolsFor(access) {
  return Object.entries(MODULE_TOOLS).filter(([module]) => access[module]).flatMap(([, tools]) => tools);
}

/** Runs one tool call; checks module access again. Returns { content, isError }. */
export async function runTool(name, input, ctx) {
  const entry = Object.entries(MODULE_TOOLS).find(([, tools]) => tools.some((t) => t.name === name));
  if (!entry) return { content: `Herramienta desconocida: ${name}`, isError: true };
  const [module, tools] = entry;
  if (!ctx.access[module]) return { content: `Sin acceso al módulo ${MODULE_NAMES[module]}.`, isError: true };
  const tool = tools.find((t) => t.name === name);
  try {
    const result = await tool.run(input && typeof input === "object" ? input : {}, ctx);
    let text = JSON.stringify(result);
    if (text.length > 60000) text = `${text.slice(0, 60000)}… [resultado recortado; pide un rango más corto]`;
    return { content: text, isError: false };
  } catch (e) {
    return { content: e instanceof ToolError ? e.message : "No se pudo obtener la información.", isError: true, error: e };
  }
}

export function makeContext({ userDb, serviceDb, access }) {
  const ctx = { userDb, serviceDb, access };
  ctx.load = makeLoaders(ctx);
  return ctx;
}
