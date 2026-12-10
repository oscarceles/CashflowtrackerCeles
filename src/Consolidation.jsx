import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { supabase } from "./supabaseClient";
import { useMember, isSuperAdmin } from "./access";
import {
  BS_SECTIONS, BS_LINES, BS_INPUT_LINES, PL_LINES, PL_SUBTOTALS, TAX_RATES, buildModel, buildAdjusted, withProjectedTax, bsTotals, sumPl, signedPl, nextPeriodId, prevPeriodId, parseAmount,
} from "./consolidationEngine";
import { analysePeriod } from "./consolidationAnalysis";
import ImportPanel, { importToValues } from "./ConsolidationImport";
import { lineLabel } from "./erpImport";
import { fetchTrmMonth } from "./banrepRates";
import { fetchFixMonth } from "./banxicoRates";
import { fetchDolarMonth } from "./bcchRates";
import ErpConnectionsTab from "./ErpConnections";
import ErpDocumentsTab from "./ErpDocuments";
import { loadErpDocument } from "./cashflowErpData";
import { DOC_ENTITIES, DOC_KINDS, FIGURES_ORDER } from "./contpaqDocs";

const MONTHS = ["Ene", "Feb", "Mar", "Abr", "May", "Jun", "Jul", "Ago", "Sep", "Oct", "Nov", "Dic"];
const MONTH_NAMES = ["Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio", "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"];
const periodLabel = (id) => (id ? `${MONTH_NAMES[+id.slice(5) - 1]} ${id.slice(0, 4)}` : "");
const fmt = (n, decimals = 0) => (Number.isFinite(n) ? n : 0).toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
const money = (n) => { const v = Number(n) || 0; const s = fmt(Math.abs(v)); return v < 0 ? `(${s})` : s; };

function downloadCsv(filename, rows) {
  const csv = rows.map((r) => r.map((c) => { const s = c == null ? "" : String(c); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; }).join(",")).join("\n");
  const url = URL.createObjectURL(new Blob(["﻿" + csv], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url; a.download = filename; a.click();
  URL.revokeObjectURL(url);
}

/** Amount field: accepts 1.234.567,89 or 1,234,567.89 (paste from the PDFs/Excel), shows thousands separators. */
function AmountInput({ value, onCommit, disabled, placeholder, decimals = 2 }) {
  const [focused, setFocused] = useState(false);
  const [text, setText] = useState("");
  const shown = focused ? text : value == null || value === "" ? "" : fmt(Number(value), decimals);
  return (
    <input className="cons-amount" inputMode="decimal" value={shown} placeholder={placeholder || "0"} disabled={disabled}
      onFocus={() => { setFocused(true); setText(value == null || value === "" ? "" : String(value)); }}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => {
        setFocused(false);
        if (text === (value == null ? "" : String(value))) return; // untouched: 17.264 must not be re-read as 17,264
        if (text.trim() === "") { if (value != null && value !== "") onCommit(null); return; }
        const n = parseAmount(text);
        if (Number.isFinite(n) && n !== Number(value)) onCommit(n);
      }}
      onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} />
  );
}

export function useConsolidationData() {
  const [state, setState] = useState({ entities: [], periods: [], entries: [], docs: [], maps: {}, loading: true, error: null });
  const reload = async () => {
    const [e, p, x, d, m] = await Promise.all([
      supabase.from("consolidation_entities").select("*").order("sort_order"),
      supabase.from("consolidation_periods").select("*").order("id"),
      supabase.from("consolidation_entries").select("*"),
      supabase.from("board_entity_documents").select("*").eq("entity", "group").order("name"),
      supabase.from("consolidation_account_maps").select("entity_id, code, line, ic_entity"),
    ]);
    const mapsMissing = m.error && /consolidation_account_maps/.test(m.error.message || "");
    const err = e.error || p.error || x.error || d.error || (mapsMissing ? { message: "Falta la tabla consolidation_account_maps (supabase/board.sql): las asignaciones sugeridas funcionan, pero no se pueden guardar." } : m.error);
    const maps = {};
    for (const row of m.data || []) (maps[row.entity_id] ||= {})[row.code] = { line: row.line, ic_entity: row.ic_entity };
    setState({ entities: e.data || [], periods: p.data || [], entries: x.data || [], docs: d.data || [], maps, loading: false, error: err?.message || null });
  };
  useEffect(() => { reload(); }, []);
  return { ...state, reload, setState };
}

/* ---------------- tabs ---------------- */

const SEVERITY = { error: { label: "Crítica", plural: "críticas" }, warning: { label: "Advertencia", plural: "advertencias" }, info: { label: "Revisión", plural: "para revisar" } };
const countBy = (alerts) => ({ error: alerts.filter((a) => a.severity === "error").length, warning: alerts.filter((a) => a.severity === "warning").length, info: alerts.filter((a) => a.severity === "info").length });

function AlertsBanner({ alerts, onOpen }) {
  const c = countBy(alerts);
  if (!alerts.length) return <div className="cons-alerts-banner is-clean">✓ La revisión automática no encontró alertas para este mes.</div>;
  return (
    <button className={`cons-alerts-banner is-${c.error ? "error" : c.warning ? "warning" : "info"}`} onClick={onOpen}>
      <b>Revisión automática:</b>
      {Object.keys(SEVERITY).filter((k) => c[k]).map((k) => <span key={k} className={`cons-sev is-${k}`}>{c[k]} {c[k] === 1 ? SEVERITY[k].label.toLowerCase() : SEVERITY[k].plural}</span>)}
      <span className="cons-alerts-banner-go">Ver alertas →</span>
    </button>
  );
}

function AlertsTab({ alerts, onAction, editable }) {
  const [severity, setSeverity] = useState("all");
  const c = countBy(alerts);
  const shown = alerts.filter((a) => severity === "all" || a.severity === severity);
  const scopes = [...new Set(shown.map((a) => a.scope))];
  return (
    <div>
      <div className="cons-card-head">
        <div className="cons-map-filters">
          <button className={severity === "all" ? "is-active" : ""} onClick={() => setSeverity("all")}>Todas <span>{alerts.length}</span></button>
          {Object.keys(SEVERITY).map((k) => <button key={k} className={severity === k ? "is-active" : ""} onClick={() => setSeverity(k)}>{SEVERITY[k].label} <span>{c[k]}</span></button>)}
        </div>
      </div>
      {!shown.length && <div className="board-empty-state">Sin alertas{severity !== "all" ? " de este tipo" : ""} ✓</div>}
      {scopes.map((scope) => (
        <section key={scope} className="cons-card">
          <h3>{scope}</h3>
          <ul className="cons-alerts">
            {shown.filter((a) => a.scope === scope).map((a) => (
              <li key={a.id} className={`is-${a.severity}`}>
                <span className={`cons-sev is-${a.severity}`}>{SEVERITY[a.severity].label}</span>
                <div>
                  <b>{a.title}</b>
                  {a.detail && <p>{a.detail}</p>}
                  {a.fix && <p className="cons-alert-fix"><strong>Cómo corregirlo:</strong> {a.fix}</p>}
                  {a.actions.length > 0 && (
                    <div className="cons-alert-actions">
                      {a.actions.filter((x) => editable || x.type === "goto").map((x, i) => <button key={i} className={x.type === "goto" ? "people-secondary-button" : "admin-primary-button"} onClick={() => onAction(x)}>{x.label}</button>)}
                    </div>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </section>
      ))}
      <p className="admin-note">La revisión se recalcula con cada cambio. Revisa: integridad de cada balanza (cuadre, fecha, moneda, cuentas sin asignar, saldos contrarios a su naturaleza, cuentas transitorias), cuadre de cada entidad, tasas de cambio, conciliación intercompañía por par de entidades y variaciones relevantes contra el mes anterior (más de 20% y sobre la materialidad: el mayor entre USD 1.000 y 1% de los ingresos del mes). Es una ayuda para el cierre; las cifras deben revisarlas el contador o el controller.</p>
    </div>
  );
}

function SummaryTab({ model, periodId, onGo, alerts }) {
  const pl = model.consolidatedMonth(periodId);
  const bs = model.consolidatedBalance(periodId);
  const prev = model.consolidatedMonth(prevPeriodId(periodId));
  const draft = model.periodById[periodId]?.status === "draft";
  const items = draft ? [...model.checklist(periodId), { label: "Sin alertas críticas en la revisión automática", ok: !alerts.some((a) => a.severity === "error") }] : [];
  const delta = (a, b) => (b ? ((a - b) / Math.abs(b)) * 100 : null);
  const tiles = [
    ["Ingresos del mes", pl?.lines.revenue, prev?.lines.revenue],
    ["Utilidad bruta", pl ? sumPl(pl.lines, PL_SUBTOTALS.gross_profit.keys) : null, prev ? sumPl(prev.lines, PL_SUBTOTALS.gross_profit.keys) : null],
    ["Utilidad neta del mes", pl?.net, prev?.net],
    ["Efectivo consolidado", bs?.total.cash, null],
  ];
  return (
    <div>
      <div className="cons-tiles">
        {tiles.map(([label, v, p]) => {
          const d = v != null && p != null ? delta(v, p) : null;
          return (
            <div key={label} className="cons-tile">
              <span>{label}</span>
              <b>{v == null ? "—" : `$${money(v)}`}</b>
              {d != null && <small className={d >= 0 ? "is-up" : "is-down"}>{d >= 0 ? "▲" : "▼"} {Math.abs(d).toFixed(1)}% vs {periodLabel(prevPeriodId(periodId))}</small>}
            </div>
          );
        })}
      </div>
      {draft && <AlertsBanner alerts={alerts} onOpen={() => onGo("alerts")} />}
      {draft ? (
        <section className="cons-card">
          <h3>Lista de cierre de {periodLabel(periodId)}</h3>
          <ul className="cons-checklist">
            {items.map((i) => <li key={i.label} className={i.ok ? "is-ok" : "is-pending"}><span aria-hidden="true">{i.ok ? "✓" : "○"}</span>{i.label}</li>)}
          </ul>
          <p className="admin-note">Pasos: 1) tasas del mes, 2) balanza de cada entidad importada del ERP (o cifras en moneda local), 3) eliminaciones intercompañía, 4) revisar alertas, balance y resultados, 5) cerrar el mes.</p>
          <div className="cons-steps">
            <button className="people-secondary-button" onClick={() => onGo("fx")}>1. Tasas</button>
            <button className="people-secondary-button" onClick={() => onGo("entities")}>2. Entidades</button>
            <button className="people-secondary-button" onClick={() => onGo("eliminations")}>3. Eliminaciones</button>
            <button className="people-secondary-button" onClick={() => onGo("bs")}>4. Balance</button>
            <button className="people-secondary-button" onClick={() => onGo("pl")}>Resultados</button>
          </div>
        </section>
      ) : (
        <section className="cons-card">
          <h3>{periodLabel(periodId)} · cerrado</h3>
          <p className="admin-note">{pl?.source === "history" ? "Cifras importadas de la consolidación en Excel (ya en USD)." : "Mes consolidado en la herramienta."} Las cifras no se pueden editar mientras el mes esté cerrado.</p>
        </section>
      )}
      {!draft && [...(pl?.source === "computed" ? Object.values(model.included).map((e) => model.entityMonth(periodId, e.id)?.warnings.map((w) => `${e.name}: ${w}`) || []).flat() : []), ...(bs?.warnings || [])].map((w) => (
        <div key={w} className="cons-warning" role="alert">⚠ {w}</div>
      ))}
    </div>
  );
}

/** Official sources the Tasas tab can fill from: COP from the TRM, MXN from the FIX, CLP from the dólar observado. */
const RATE_SOURCES = {
  COP: { source: "Banrep", decimals: 2, fetchMonth: fetchTrmMonth, dayType: "días" },
  MXN: { source: "Banxico", decimals: 4, fetchMonth: fetchFixMonth, dayType: "días hábiles" },
  CLP: { source: "Banco Central de Chile", decimals: 2, fetchMonth: fetchDolarMonth, dayType: "días hábiles" },
};

function FxTab({ period, currencies, editable, onSave }) {
  const fx = period.fx || {};
  // Latest rates, including an edit still being saved (typing a rate and clicking the button right away must not lose it).
  const latest = useRef(fx);
  useEffect(() => { latest.current = period.fx || {}; }, [period.fx]);
  const save = async (next) => {
    const before = latest.current;
    latest.current = next;
    const ok = await onSave(next);
    if (!ok && latest.current === next) latest.current = before;
    return ok;
  };
  const set = (c, type, v) => save({ ...latest.current, [c]: { ...(latest.current[c] || {}), [type]: v } });
  const [loading, setLoading] = useState(null);
  const [note, setNote] = useState(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  /** Fills a currency's rates of the month from its official source; the other currencies are not touched. */
  const fillFrom = async (c) => {
    const { source, decimals, fetchMonth, dayType } = RATE_SOURCES[c];
    setLoading(c);
    setNote(null);
    try {
      const r = await fetchMonth(period.id);
      if (!mounted.current) return; // left the tab or changed month while it was loading
      const current = latest.current[c] || {};
      const f = (v) => fmt(Number(v), decimals);
      const replaced = [["avg", "Promedio"], ["close", "Cierre"]].filter(([k]) => Number(current[k]) && f(current[k]) !== f(r[k]));
      if (replaced.length && !window.confirm(`¿Reemplazar las tasas ${c}/USD de ${periodLabel(period.id)} con las de ${source}?\n\n${replaced.map(([k, l]) => `• ${l}: ${f(current[k])} → ${f(r[k])}`).join("\n")}`)) return;
      const ok = await save({ ...latest.current, [c]: { ...current, avg: r.avg, close: r.close } });
      if (ok && mounted.current) setNote({ type: "ok", text: `Tasas ${c}/USD de ${source} guardadas: promedio ${f(r.avg)} (${r.days} ${dayType}) y cierre ${f(r.close)}.` });
    } catch (e) {
      if (mounted.current) setNote({ type: "error", text: e.message });
    } finally {
      if (mounted.current) setLoading(null);
    }
  };

  return (
    <section className="cons-card">
      <div className="cons-card-head">
        <h3>Tasas de {periodLabel(period.id)}</h3>
        {editable && (
          <div className="cons-card-actions">
            {currencies.filter((c) => RATE_SOURCES[c]).map((c) => (
              <button key={c} className="people-secondary-button" disabled={Boolean(loading)} onClick={() => fillFrom(c)}>{loading === c ? `Consultando ${RATE_SOURCES[c].source}…` : `Llenar tasas de ${RATE_SOURCES[c].source} (${c})`}</button>
            ))}
          </div>
        )}
      </div>
      {note && <div className={note.type === "error" ? "board-doc-error" : "admin-notice"} role="status">{note.text}</div>}
      <p className="admin-note">Moneda local por 1 USD. Promedio del mes para el estado de resultados; cierre del último día del mes para el balance.{editable ? " Los botones llenan COP con la TRM oficial (Banrep) y MXN con el FIX (Banxico) y CLP con el dólar observado (Banco Central de Chile)." : ""}</p>
      <table className="admin-table cons-table">
        <thead><tr><th>Moneda</th><th className="num">Promedio del mes</th><th className="num">Cierre del mes</th></tr></thead>
        <tbody>
          {currencies.map((c) => (
            <tr key={c}>
              <td><b>{c}</b> / USD</td>
              <td className="num"><AmountInput value={fx[c]?.avg} decimals={RATE_SOURCES[c]?.decimals} disabled={!editable || Boolean(loading)} onCommit={(v) => set(c, "avg", v)} /></td>
              <td className="num"><AmountInput value={fx[c]?.close} decimals={RATE_SOURCES[c]?.decimals} disabled={!editable || Boolean(loading)} onCommit={(v) => set(c, "close", v)} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

/**
 * Entities without an ERP API (Xeles, CONTPAQi): the documents panel, and the entity's figures taken from the month's
 * documents (balanza › auxiliar › posición financiera with income statement). After an upload for the open month the
 * figures are taken automatically (draft months); a document already uploaded is taken with the button.
 */
function EntityDocuments({ entity, entities, periodId, values, canEdit, boardEditable, onApply }) {
  const [docs, setDocs] = useState(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  const load = useCallback(async () => {
    const { data, error } = await supabase.from("cashflow_erp_documents").select("kind,file,summary,uploaded_at").eq("entity_id", entity.id).eq("period_id", periodId);
    const list = error ? [] : data || [];
    setDocs(list);
    return list;
  }, [entity.id, periodId]);
  useEffect(() => { load(); }, [load]);
  const bestOf = (list) => FIGURES_ORDER.map((k) => list.find((d) => d.kind === k)).find((d) => d && (d.kind !== "posicion" || d.summary?.withPl));
  const best = docs ? bestOf(docs) : null;
  const label = (kind) => DOC_KINDS.find((k) => k.id === kind)?.label || kind;
  const current = values.document;
  const applied = best && current?.kind === best.kind && current?.uploaded_at === best.uploaded_at;
  // A document whose debits and credits do not balance is not taken automatically, only after confirming.
  const unbalanced = (doc) => Math.abs(Number(doc?.summary?.trialDifference) || 0) > 1;

  const apply = async (doc, confirmed = false) => {
    if (unbalanced(doc) && !confirmed && !window.confirm(`${label(doc.kind)} de ${periodLabel(periodId)} no cuadra (diferencia ${fmt(doc.summary.trialDifference, 2)} ${entity.currency}). ¿Tomar sus cifras de todas formas?`)) return;
    setBusy(true); setMsg(null);
    try {
      const row = await loadErpDocument({ entityId: entity.id, periodId, kind: doc.kind });
      if (!row?.data?.import) throw new Error("El documento no tiene cifras para el balance y los resultados.");
      await onApply(row.data.import, { kind: doc.kind, file: row.file, uploaded_at: row.uploaded_at });
      setMsg({ ok: true, text: `Cifras de ${periodLabel(periodId)} tomadas de: ${label(doc.kind)} (${row.file}). Revisa abajo las cuentas sin asignar.` });
    } catch (e) { setMsg({ ok: false, text: e.message }); }
    setBusy(false);
  };
  const onChanged = async ({ periodIds, uploaded }) => {
    const list = await load();
    if (!uploaded || !canEdit || !periodIds.includes(periodId)) return;
    const doc = bestOf(list);
    if (!doc || (current?.kind === doc.kind && current?.uploaded_at === doc.uploaded_at)) return;
    if (unbalanced(doc)) { setMsg({ ok: false, text: `${label(doc.kind)} de ${periodLabel(periodId)} no cuadra: sus cifras no se tomaron. Revisa el archivo antes de usarlo.` }); return; }
    await apply(doc, true);
  };

  return (
    <>
      <ErpDocumentsTab editable={boardEditable} periodId={periodId} entities={entities} onChanged={onChanged} />
      <section className="cons-card">
        <h3>Cifras de {periodLabel(periodId)} desde los documentos</h3>
        {docs == null ? <p className="admin-note">Cargando…</p>
          : !best ? <p className="admin-note">No hay balanza, auxiliar ni posición financiera con estado de resultados de {periodLabel(periodId)}: sube uno arriba para tomar las cifras de la entidad.{current ? ` Las cifras actuales vienen de ${label(current.kind)} (${current.file}).` : ""}</p>
            : applied ? <p className="admin-note">✓ El balance y los resultados de {periodLabel(periodId)} vienen de: <b>{label(best.kind)}</b> ({best.file}).</p>
              : (
                <div className="cons-docs-apply">
                  {unbalanced(best) && <div className="cons-warning">⚠ {label(best.kind)} no cuadra: diferencia de {fmt(best.summary.trialDifference, 2)} {entity.currency} entre débitos y créditos. Revisa el archivo antes de tomar sus cifras.</div>}
                  <p className="admin-note"><b>{label(best.kind)}</b> de {periodLabel(periodId)} ({best.file}) aún no se usa en el balance y los resultados de la entidad.{current ? ` Hoy vienen de ${label(current.kind)} (${current.file}).` : values.import ? " Hoy vienen de una carga anterior." : ""}</p>
                  {canEdit ? <button className="admin-primary-button" disabled={busy} onClick={() => apply(best)}>{busy ? "Aplicando…" : "Tomar cifras del documento"}</button>
                    : <p className="admin-note">{boardEditable ? "El mes está cerrado: un Super Admin debe reabrirlo para cambiar las cifras." : "Se necesita acceso de edición a Board."}</p>}
                </div>
              )}
        {msg && <div className={msg.ok ? "admin-notice" : "board-doc-error"} role="status">{msg.text}</div>}
      </section>
    </>
  );
}

function EntityTab({ model, periodId, entity, entities, editable, boardEditable, onSave, maps, resolved, member, onMap }) {
  const e = model.entry(periodId, entity.id);
  const values = e?.values || {};
  const imported = Boolean(values.import);
  const prevYtdAuto = periodId.endsWith("-01") ? null : model.entry(prevPeriodId(periodId), entity.id)?.values?.pl_ytd;
  const month = model.entityMonth(periodId, entity.id);
  const bal = model.entityBalance(periodId, entity.id);
  const save = (patch, status) => onSave(entity.id, { ...values, ...patch }, status ?? e?.status ?? "pending");
  const setBs = (k, v) => save({ bs: { ...(values.bs || {}), [k]: v } });
  const setPl = (group, k, v) => save({ [group]: { ...(values[group] || {}), [k]: v } });
  const c = entity.currency;

  return (
    <div>
      <div className="cons-entity-head">
        <div>
          <h3>{entity.name}</h3>
          <span className="people-muted">{entity.country} · cifras en {c}{c !== "USD" ? " (se convierten a USD con las tasas del mes)" : ""}</span>
        </div>
        <div className="cons-entity-status">
          <span className={`people-chip is-${e?.status === "loaded" ? "good" : "wait"}`}>{e?.status === "loaded" ? "Cargada" : "Pendiente"}</span>
          {editable && (e?.status === "loaded"
            ? <button className="admin-link-button" onClick={() => save({}, "pending")}>Marcar pendiente</button>
            : <button className="admin-primary-button" onClick={() => save({}, "loaded")}>Marcar como cargada</button>)}
        </div>
      </div>

      {DOC_ENTITIES.includes(entity.id) && (
        <EntityDocuments
          entity={entity} entities={entities} periodId={periodId} values={values} canEdit={editable} boardEditable={boardEditable}
          onApply={(imp, document) => onSave(entity.id, { ...importToValues({ values, imp, maps, entity, entities, model, periodId }), document }, "loaded")} />
      )}

      <ImportPanel
        key={`${periodId}-${entity.id}`} entity={entity} entities={entities} periodId={periodId} model={model} values={values} resolved={resolved} editable={editable} member={member}
        onImport={(imp) => save(importToValues({ values, imp, maps, entity, entities, model, periodId }), "loaded")}
        onRemove={() => { if (window.confirm("¿Quitar la balanza importada? Las cifras actuales del balance y resultados se conservan y quedan editables a mano.")) { const { import: _drop, ...rest } = values; onSave(entity.id, rest, e?.status || "pending"); } }}
        onMap={onMap} />

      <div className="cons-entity-grid">
        <section className="cons-card">
          <h3>Balance general al cierre del mes <span className="people-muted">({c}{imported ? " · desde la balanza" : ""})</span></h3>
          <table className="cons-form">
            <tbody>
              {BS_SECTIONS.map((s) => (
                <React.Fragment key={s.key}>
                  <tr className="cons-form-section"><td colSpan={3}>{s.label}</td></tr>
                  {BS_INPUT_LINES.filter((l) => l.section === s.key).map((l) => (
                    <tr key={l.key}>
                      <td>{l.label}</td>
                      <td className="num"><AmountInput value={values.bs?.[l.key]} disabled={!editable} onCommit={(v) => setBs(l.key, v)} /></td>
                      <td className="num people-muted">{bal ? money(bal.usd[l.key]) : ""}</td>
                    </tr>
                  ))}
                  {s.key === "equity" && (
                    <>
                      <tr className="is-derived"><td>Resultado del ejercicio <small>(del estado de resultados)</small></td><td className="num">{bal ? fmt(bal.local.net_income, 2) : "—"}</td><td className="num people-muted">{bal ? money(bal.usd.net_income) : ""}</td></tr>
                      <tr className="is-derived"><td>Ajuste por conversión (CTA)</td><td className="num">—</td><td className="num people-muted">{bal ? money(bal.usd.cta) : ""}</td></tr>
                    </>
                  )}
                </React.Fragment>
              ))}
            </tbody>
            {bal && (
              <tfoot>
                <tr><td>Total activos</td><td className="num">{fmt(bal.localTotals.assets, 2)}</td><td className="num">{money(bal.usdTotals.assets)}</td></tr>
                <tr><td>Total pasivos + patrimonio</td><td className="num">{fmt(bal.localTotals.liabilities_equity, 2)}</td><td className="num">{money(bal.usdTotals.liabilities_equity)}</td></tr>
                <tr className={Math.abs(bal.localTotals.difference) > 1 ? "is-bad" : "is-good"}>
                  <td>Diferencia</td><td className="num">{fmt(bal.localTotals.difference, 2)}</td><td className="num">{Math.abs(bal.localTotals.difference) > 1 ? "No cuadra" : "Cuadra ✓"}</td>
                </tr>
              </tfoot>
            )}
          </table>
          <p className="admin-note">Columna gris: USD a tasa de cierre. {imported ? "Las cifras vienen de la balanza importada: para cambiarlas, reasigna las cuentas (un cambio de asignación vuelve a calcularlas)." : "Ingresa los saldos como aparecen en el balance (en positivo)."}</p>
        </section>

        <section className="cons-card">
          <h3>Estado de resultados acumulado <span className="people-muted">({c})</span></h3>
          <table className="cons-form">
            <thead><tr><th /><th className="num">Acumulado a {MONTHS[+periodId.slice(5) - 1]}</th><th className="num">Acumulado mes anterior</th><th className="num">Mes</th><th className="num">Mes USD</th></tr></thead>
            <tbody>
              {PL_LINES.map((l) => (
                <tr key={l.key}>
                  <td>{l.label}{l.signed && <small> (+ ingreso / − gasto)</small>}</td>
                  <td className="num"><AmountInput value={values.pl_ytd?.[l.key]} disabled={!editable} onCommit={(v) => setPl("pl_ytd", l.key, v)} /></td>
                  <td className="num">
                    {periodId.endsWith("-01") ? <span className="people-muted">— (enero)</span>
                      : prevYtdAuto ? <span className="people-muted" title="Tomado del mes anterior cargado en la herramienta">{fmt(Number(prevYtdAuto[l.key] || 0), 2)}</span>
                        : <AmountInput value={values.pl_prev_ytd?.[l.key]} disabled={!editable} placeholder="del EEFF anterior" onCommit={(v) => setPl("pl_prev_ytd", l.key, v)} />}
                  </td>
                  <td className="num">{month ? money(month.local[l.key]) : ""}</td>
                  <td className="num people-muted">{month ? money(month.lines[l.key]) : ""}</td>
                </tr>
              ))}
            </tbody>
            {month && (
              <tfoot><tr><td>Utilidad (pérdida) neta</td><td className="num">{fmt(sumPl(signedPl(values.pl_ytd || {})), 2)}</td><td /><td className="num">{money(sumPl(month.local))}</td><td className="num">{money(month.net)}</td></tr></tfoot>
            )}
          </table>
          <p className="admin-note">
            Copia el estado de resultados acumulado del año tal como lo entrega el contador (costos y gastos en positivo). El mes se calcula restando el acumulado del mes anterior
            {prevYtdAuto ? ", que se toma del mes anterior cargado aquí." : "; si el mes anterior no está cargado en la herramienta, escríbelo en la columna del medio (del estado financiero del mes anterior)."}
          </p>
          {month?.warnings.map((w) => <div key={w} className="cons-warning">⚠ {w}</div>)}
        </section>
      </div>
      {bal?.warnings.map((w) => <div key={w} className="cons-warning">⚠ {w}</div>)}
    </div>
  );
}

function SuggestedEliminations({ suggestion, entities, editable, onApply }) {
  if (!suggestion?.items.length) {
    return (
      <section className="cons-card">
        <h3>Eliminaciones sugeridas</h3>
        <p className="admin-note">Se calculan solas a partir de las cuentas marcadas como intercompañía en las balanzas importadas (columna Intercompañía de cada entidad). Aún no hay cuentas intercompañía en este mes.</p>
      </section>
    );
  }
  const name = (id) => entities.find((x) => x.id === id)?.name || id;
  return (
    <section className="cons-card">
      <div className="cons-card-head">
        <h3>Eliminaciones sugeridas <span className="people-muted">(USD, desde las cuentas intercompañía)</span></h3>
        {editable && <button className="admin-primary-button" onClick={onApply}>Aplicar sugeridas</button>}
      </div>
      <div className="admin-table-wrap">
        <table className="admin-table cons-table">
          <thead><tr><th>Par de entidades</th><th className="num">Activos IC</th><th className="num">Pasivos / patrimonio IC</th><th className="num">Diferencia balance</th><th className="num">Efecto neto en utilidad</th></tr></thead>
          <tbody>
            {Object.values(suggestion.pairs).map((p) => {
              const d = p.bsAssets - p.bsCredit;
              return (
                <tr key={p.entities.join("|")}>
                  <td>{p.entities.map(name).join(" ↔ ")}</td>
                  <td className="num">{money(p.bsAssets)}</td>
                  <td className="num">{money(p.bsCredit)}</td>
                  <td className={`num ${Math.abs(d) > 100 ? "cons-text-bad" : "cons-text-good"}`}>{Math.abs(d) > 0.5 ? money(d) : "0 ✓"}</td>
                  <td className={`num ${Math.abs(p.pl) > 100 ? "cons-text-bad" : "cons-text-good"}`}>{Math.abs(p.pl) > 0.5 ? money(p.pl) : "0 ✓"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <details className="cons-details">
        <summary>Detalle de {suggestion.items.length} partidas</summary>
        <table className="admin-table cons-table">
          <thead><tr><th>Entidad</th><th>Cuenta</th><th>Contraparte</th><th>Línea</th><th className="num">USD a eliminar</th></tr></thead>
          <tbody>
            {suggestion.items.map((i) => (
              <tr key={`${i.entity.id}-${i.row.code}`}>
                <td>{i.entity.name}</td>
                <td>{i.row.code === i.row.name ? i.row.name : `${i.row.code} ${i.row.name}`}</td>
                <td>{i.row.ic === "unknown" ? "Sin definir" : name(i.row.ic)}</td>
                <td>{lineLabel(i.row.line)}{i.kind === "pl" ? " (mes)" : ""}</td>
                <td className="num">{money(-i.amount)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
      <p className="admin-note">Cada saldo intercompañía se reversa en su línea (balance a tasa de cierre; resultados del mes a tasa promedio). Si un par no concilia, la diferencia queda visible en el cuadre de las eliminaciones: corrígela en la entidad que corresponda en lugar de forzarla.</p>
    </section>
  );
}

function EliminationsTab({ model, periodId, editable, onSave, suggestion, entities }) {
  const e = model.entry(periodId, "eliminations");
  const values = e?.values || {};
  const prev = model.entry(prevPeriodId(periodId), "eliminations");
  const bsT = bsTotals(values.bs || {});
  const plNet = sumPl(values.pl || {});
  const save = (patch) => onSave("eliminations", { ...values, ...patch }, "loaded");
  return (
    <>
    <SuggestedEliminations suggestion={suggestion} entities={entities} editable={editable} onApply={() => save({ bs: suggestion.bs, pl: suggestion.pl, applied_suggestion_at: new Date().toISOString() })} />
    <div className="cons-entity-grid">
      <section className="cons-card">
        <h3>Eliminaciones de balance <span className="people-muted">(USD)</span></h3>
        <p className="admin-note">Ajustes con signo sobre el consolidado. Ej.: cuenta por cobrar de Celes a Biai por 50.000 → Cuentas por cobrar −50.000 y Cuentas por pagar −50.000.</p>
        <table className="cons-form">
          <tbody>
            {BS_INPUT_LINES.map((l) => (
              <tr key={l.key}><td>{l.label}</td><td className="num"><AmountInput value={values.bs?.[l.key]} disabled={!editable} onCommit={(v) => save({ bs: { ...(values.bs || {}), [l.key]: v } })} /></td></tr>
            ))}
          </tbody>
          <tfoot>
            <tr><td>Activos</td><td className="num">{money(bsT.assets)}</td></tr>
            <tr><td>Pasivos + patrimonio</td><td className="num">{money(bsT.liabilities_equity)}</td></tr>
            <tr className={Math.abs(bsT.difference) > 0.5 ? "is-bad" : "is-good"}><td>Diferencia</td><td className="num">{Math.abs(bsT.difference) > 0.5 ? money(bsT.difference) : "Cuadra ✓"}</td></tr>
          </tfoot>
        </table>
      </section>
      <section className="cons-card">
        <h3>Eliminaciones de resultados del mes <span className="people-muted">(USD)</span></h3>
        <p className="admin-note">Ingresos y gastos entre compañías del grupo. Ej.: Celes factura 10.000 a Xeles → Ingresos −10.000 y Gastos operacionales +10.000 (debe netear en cero).</p>
        <table className="cons-form">
          <tbody>
            {PL_LINES.map((l) => (
              <tr key={l.key}><td>{l.label}</td><td className="num"><AmountInput value={values.pl?.[l.key]} disabled={!editable} onCommit={(v) => save({ pl: { ...(values.pl || {}), [l.key]: v } })} /></td></tr>
            ))}
          </tbody>
          <tfoot>
            <tr className={Math.abs(plNet) > 0.5 ? "is-bad" : "is-good"}><td>Efecto neto en la utilidad</td><td className="num">{Math.abs(plNet) > 0.5 ? money(plNet) : "0 ✓"}</td></tr>
          </tfoot>
        </table>
        {editable && prev?.values && (
          <button className="people-secondary-button" onClick={() => save({ bs: { ...(prev.values.bs || {}) }, pl: { ...(prev.values.pl || {}) } })}>Copiar eliminaciones de {periodLabel(prevPeriodId(periodId))}</button>
        )}
      </section>
    </div>
    </>
  );
}

function BalanceTab({ model, periodId, entities }) {
  const [compare, setCompare] = useState("prev-dec");
  const bs = model.consolidatedBalance(periodId);
  const compareId = compare === "prev-dec" ? `${+periodId.slice(0, 4) - 1}-12` : prevPeriodId(periodId);
  const cmp = model.consolidatedBalance(compareId);
  if (!bs) return <div className="board-empty-state">Aún no hay balances cargados para {periodLabel(periodId)}.</div>;
  const cols = [
    ...entities.filter((e) => bs.columns[e.id]).map((e) => ({ id: e.id, label: e.name.split(" ")[0], sub: e.currency === "USD" ? "USD" : `${e.currency} → USD` })),
    ...(bs.columns.eliminations ? [{ id: "eliminations", label: "Eliminaciones", sub: "Intercompañía" }] : []),
    ...(bs.columns.revenue_adjustment ? [{ id: "revenue_adjustment", label: "Ajuste ingresos", sub: "Mensualización" }] : []),
  ];
  const suffix = model.adjusted ? "-adjusted" : "";
  const rows = [];
  for (const s of BS_SECTIONS) {
    rows.push({ type: "section", label: s.label });
    for (const l of BS_LINES.filter((x) => x.section === s.key)) rows.push({ type: "line", key: l.key, label: l.label });
    rows.push({ type: "total", key: s.key, label: s.total });
    if (s.key === "noncurrent_assets") rows.push({ type: "grand", key: "assets", label: "TOTAL ACTIVOS" });
    if (s.key === "noncurrent_liabilities") rows.push({ type: "grand", key: "liabilities", label: "TOTAL PASIVOS" });
  }
  rows.push({ type: "grand", key: "liabilities_equity", label: "TOTAL PASIVOS + PATRIMONIO" });
  const cell = (obj, r) => (r.type === "line" ? obj?.[r.key] : r.type === "total" || r.type === "grand" ? (obj ? bsTotals(obj)[r.key] : null) : null);
  const exportCsv = () => downloadCsv(`balance-consolidado-${periodId}${suffix}.csv`, [
    [`Celes Group — Balance consolidado ${model.adjusted ? "adjusted, ingresos mensualizados " : ""}(USD)`, periodLabel(periodId)], [],
    ["", ...cols.map((c) => c.label), `Consolidado ${periodLabel(periodId)}`, cmp ? `Consolidado ${periodLabel(compareId)}` : ""],
    ...rows.filter((r) => r.type !== "section").map((r) => [r.label, ...cols.map((c) => cell(bs.columns[c.id], r)?.toFixed(2) ?? ""), cell(bs.total, r)?.toFixed(2) ?? "", cmp ? cell(cmp.total, r)?.toFixed(2) ?? "" : ""]),
  ]);
  return (
    <section className="cons-card">
      <div className="cons-card-head">
        <h3>Balance consolidado al cierre de {periodLabel(periodId)} <span className="people-muted">(USD{model.adjusted ? " · Adjusted" : ""})</span></h3>
        <div className="cons-card-actions">
          <label className="people-muted">Comparar con&nbsp;
            <select value={compare} onChange={(e) => setCompare(e.target.value)}>
              <option value="prev-dec">Diciembre {+periodId.slice(0, 4) - 1}</option>
              <option value="prev-month">{periodLabel(prevPeriodId(periodId))}</option>
            </select>
          </label>
          <button className="people-secondary-button" onClick={exportCsv}>Descargar CSV</button>
        </div>
      </div>
      <div className="admin-table-wrap">
        <table className="admin-table cons-table cons-statement">
          <thead>
            <tr><th />{cols.map((c) => <th key={c.id} className="num">{c.label}<small>{c.sub}</small></th>)}<th className="num is-total">Consolidado<small>{periodLabel(periodId)}</small></th><th className="num">Consolidado<small>{periodLabel(compareId)}</small></th></tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (r.type === "section"
              ? <tr key={i} className="cons-row-section"><td colSpan={cols.length + 3}>{r.label}</td></tr>
              : (
                <tr key={i} className={`cons-row-${r.type}`}>
                  <td>{r.label}</td>
                  {cols.map((c) => <td key={c.id} className="num">{money(cell(bs.columns[c.id], r))}</td>)}
                  <td className="num is-total">{money(cell(bs.total, r))}</td>
                  <td className="num">{cmp ? money(cell(cmp.total, r)) : "—"}</td>
                </tr>
              )))}
          </tbody>
        </table>
      </div>
      <p className="admin-note">
        {bs.source === "history" ? "Mes importado de la consolidación en Excel." : "Activos y pasivos a tasa de cierre; resultado del ejercicio = suma de los resultados mensuales en USD; la diferencia por conversión se muestra en el CTA."}
        {" "}Los valores entre paréntesis son negativos.
        {model.adjusted && ` Adjusted: el resultado del ejercicio usa los ingresos mensualizados; la diferencia acumulada contra los ingresos reportados (${money(bs.adjustment)}) se muestra como ingresos por facturar (otros activos corrientes) si es positiva o como ingresos diferidos (otros pasivos corrientes) si es negativa. El último mes con cifras del año no tiene diferencia.`}
      </p>
      {bs.warnings.map((w) => <div key={w} className="cons-warning">⚠ {w}</div>)}
    </section>
  );
}

const TAX_NOTE = "* Impuesto de renta proyectado: es una proyección fuera de la contabilidad, no el impuesto registrado en los libros. Se calcula por entidad con la tasa de renta de su país (Estados Unidos 21% federal, Colombia 35%, México 30%) sobre su utilidad antes de impuestos acumulada del año en USD, sin compensar pérdidas entre entidades ni de años anteriores; un mes con pérdida reversa el impuesto acumulado del año hasta cero. En los meses importados del Excel la base es la utilidad neta por entidad del archivo. La utilidad neta de este estado incluye ese impuesto proyectado; el balance y la utilidad por entidad siguen con las cifras contables.";

function ResultsTab({ model, periods, entities, periodId }) {
  const years = [...new Set(periods.map((p) => p.id.slice(0, 4)))].sort().reverse();
  const [year, setYear] = useState(periodId.slice(0, 4));
  const months = Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, "0")}`);
  const data = months.map((m) => (model.periodById[m] ? model.consolidatedMonth(m) : null));
  const rows = [];
  // The income tax row is a projection outside the books (withProjectedTax): statutory rate of each entity's country.
  const taxLabel = (label) => (model.projectedTax ? `${label} (proyectado*)` : label);
  for (const l of PL_LINES) {
    rows.push({ key: l.key, label: l.key === "income_tax" ? taxLabel(l.label) : l.label, value: (d) => d?.lines[l.key] });
    const sub = Object.values(PL_SUBTOTALS).find((s) => s.after === l.key);
    if (sub) rows.push({ key: sub.label, label: sub.after === "income_tax" ? taxLabel(sub.label) : sub.label, subtotal: true, value: (d) => (d ? sumPl(d.lines, sub.keys) : null) });
  }
  const included = entities.filter((e) => e.included);
  const taxRows = model.projectedTax ? [
    ...included.map((e) => ({ key: `tax-${e.id}`, label: `${e.name} (${Math.round((TAX_RATES[e.id]?.rate || 0) * 100)}%)`, value: (d) => (d?.projectedTax ? -d.projectedTax.byEntity[e.id]?.tax : null) })),
    { key: "tax-booked", label: "Impuesto registrado en contabilidad (referencia)", value: (d) => d?.bookedTax },
  ] : [];
  const ytd = (fn) => data.reduce((s, d) => s + (fn(d) || 0), 0);
  const adjRows = model.adjusted ? [
    { key: "reported", label: "Ingresos reportados", value: (d) => d?.reportedRevenue },
    { key: "adjustment", label: "Ajuste por mensualización", value: (d) => d?.adjustment },
  ] : [];
  const entityRows = [
    ...included.map((e) => ({ key: e.id, label: e.name, value: (d) => (d?.byEntity?.[e.id] == null ? null : Number(d.byEntity[e.id])) })),
    ...(model.adjusted ? [{ key: "adjustment", label: "Ajuste por mensualización de ingresos", value: (d) => d?.adjustment }] : []),
  ];
  const csvRow = (r) => [r.label, ...data.map((d) => (r.value(d) == null ? "" : r.value(d).toFixed(2))), ytd(r.value).toFixed(2)];
  const exportCsv = () => downloadCsv(`resultados-consolidados-${year}${model.adjusted ? "-adjusted" : ""}.csv`, [
    [`Celes Group — Estado de resultados consolidado ${model.adjusted ? "adjusted, ingresos mensualizados " : ""}(USD)`, year], [],
    ["", ...MONTHS, `Acumulado ${year}`],
    ...rows.map(csvRow),
    ...(adjRows.length ? [[], ["Mensualización de ingresos"], ...adjRows.map(csvRow)] : []),
    ...(taxRows.length ? [[], ["Impuesto de renta proyectado por entidad (proyección fuera de la contabilidad)"], ...taxRows.map(csvRow), [], [TAX_NOTE]] : []),
    [], ["Utilidad neta por entidad"],
    ...entityRows.map(csvRow),
  ]);
  const avg = model.adjusted ? model.years?.[year] : null;
  return (
    <section className="cons-card">
      <div className="cons-card-head">
        <h3>Estado de resultados consolidado <span className="people-muted">(USD, mensual{model.adjusted ? " · Adjusted" : ""})</span></h3>
        <div className="cons-card-actions">
          <select value={year} onChange={(e) => setYear(e.target.value)}>{years.map((y) => <option key={y}>{y}</option>)}</select>
          <button className="people-secondary-button" onClick={exportCsv}>Descargar CSV</button>
        </div>
      </div>
      <div className="admin-table-wrap">
        <table className="admin-table cons-table cons-statement cons-monthly">
          <thead><tr><th />{MONTHS.map((m, i) => <th key={m} className={`num${data[i]?.source === "history" ? " is-history" : ""}`}>{m}</th>)}<th className="num is-total">Acum. {year}</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key} className={r.subtotal ? "cons-row-total" : "cons-row-line"}>
                <td>{r.label}</td>
                {data.map((d, i) => <td key={i} className="num">{d ? money(r.value(d)) : ""}</td>)}
                <td className="num is-total">{money(ytd(r.value))}</td>
              </tr>
            ))}
            {adjRows.length > 0 && <tr className="cons-row-section"><td colSpan={14}>Mensualización de ingresos</td></tr>}
            {adjRows.map((r) => (
              <tr key={r.key} className="cons-row-line">
                <td>{r.label}</td>
                {data.map((d, i) => <td key={i} className="num">{d ? money(r.value(d)) : ""}</td>)}
                <td className="num is-total">{money(ytd(r.value))}</td>
              </tr>
            ))}
            {taxRows.length > 0 && <tr className="cons-row-section"><td colSpan={14}>Impuesto de renta proyectado por entidad · proyección fuera de la contabilidad</td></tr>}
            {taxRows.map((r) => (
              <tr key={r.key} className="cons-row-line">
                <td>{r.label}</td>
                {data.map((d, i) => <td key={i} className="num">{d ? money(r.value(d)) : ""}</td>)}
                <td className="num is-total">{money(ytd(r.value))}</td>
              </tr>
            ))}
            <tr className="cons-row-section"><td colSpan={14}>Utilidad neta por entidad (contable)</td></tr>
            {entityRows.map((r) => (
              <tr key={r.key} className="cons-row-line">
                <td>{r.label}</td>
                {data.map((d, i) => <td key={i} className="num">{r.value(d) == null ? "" : money(r.value(d))}</td>)}
                <td className="num is-total">{money(ytd(r.value))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {model.projectedTax && <p className="admin-note cons-tax-note">{TAX_NOTE}</p>}
      <p className="admin-note">
        Meses en gris: importados de la consolidación en Excel. La utilidad por entidad no incluye eliminaciones{model.adjusted ? " ni el ajuste por mensualización, que se muestra aparte" : ""}.
        {avg && ` Adjusted: los ingresos de cada mes son el promedio de ${year} (${money(avg.total)} en ${avg.months.length} ${avg.months.length === 1 ? "mes" : "meses"} con cifras = ${money(avg.average)} por mes); los demás rubros quedan como se reportaron. El acumulado del año no cambia y el promedio se recalcula al cargar cada mes.`}
      </p>
    </section>
  );
}

/* ---------------- main ---------------- */

const TABS = [
  { id: "summary", label: "Resumen" }, { id: "alerts", label: "Alertas" }, { id: "fx", label: "Tasas" }, { id: "entities", label: "Entidades" },
  { id: "eliminations", label: "Eliminaciones" }, { id: "bs", label: "Balance" }, { id: "pl", label: "Resultados" },
  { id: "erp", label: "Conexiones ERP (prueba)", editOnly: true },
];

export default function FinancialsTool({ editable }) {
  const member = useMember();
  const { entities, periods, entries, docs, maps, loading, error, reload, setState } = useConsolidationData();
  const [periodId, setPeriodId] = useState(null);
  const [tab, setTab] = useState("summary");
  const [view, setView] = useState("normal");
  const [entityId, setEntityId] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const model = useMemo(() => buildModel({ periods, entries, entities }), [periods, entries, entities]);
  const adjusted = useMemo(() => buildAdjusted(model), [model]);
  const shown = view === "adjusted" ? adjusted : model;
  // Resultados: income tax projected per entity at its country's rate (outside the books), on the normal entity figures.
  const withTax = useMemo(() => withProjectedTax(shown, model), [shown, model]);
  const analysis = useMemo(() => (periodId ? analysePeriod({ model, entities, maps, periodId }) : { alerts: [], resolve: () => null, eliminations: null }), [model, entities, maps, periodId]);

  useEffect(() => {
    if (!periodId && periods.length) setPeriodId((periods.find((p) => p.status === "draft") || periods[periods.length - 1]).id);
    if (!entityId && entities.length) setEntityId(entities.find((e) => e.included)?.id);
  }, [periods, entities]);

  const period = periods.find((p) => p.id === periodId);
  const canEdit = editable && period?.status === "draft";
  const included = entities.filter((e) => e.included);
  const currencies = [...new Set(included.map((e) => e.currency).filter((c) => c !== "USD"))];

  const saveEntry = async (eid, values, status) => {
    setMessage(null);
    const { data, error: err } = await supabase.from("consolidation_entries")
      .upsert({ period_id: periodId, entity_id: eid, kind: "input", values, status }, { onConflict: "period_id,entity_id,kind" }).select().single();
    if (err) { setMessage({ type: "error", text: err.message }); reload(); return; }
    setState((s) => ({ ...s, entries: [...s.entries.filter((x) => !(x.period_id === periodId && x.entity_id === eid && x.kind === "input")), data] }));
  };

  /** Saves account mappings for an entity (remembered for every month) and recalculates this month's statements. */
  const saveMaps = async (eid, rows) => {
    setMessage(null);
    const clean = rows.filter((r) => r.code);
    const upserts = clean.filter((r) => r.line).map((r) => ({ entity_id: eid, code: r.code, name: r.name || null, line: r.line, ic_entity: r.ic_entity && r.ic_entity !== "unknown" ? r.ic_entity : null }));
    const removals = clean.filter((r) => !r.line).map((r) => r.code);
    if (upserts.length) {
      const { error: err } = await supabase.from("consolidation_account_maps").upsert(upserts, { onConflict: "entity_id,code" });
      if (err) { setMessage({ type: "error", text: err.message }); return; }
    }
    if (removals.length) {
      const { error: err } = await supabase.from("consolidation_account_maps").delete().eq("entity_id", eid).in("code", removals);
      if (err) { setMessage({ type: "error", text: err.message }); return; }
    }
    const nextMaps = { ...maps, [eid]: { ...(maps[eid] || {}) } };
    for (const u of upserts) nextMaps[eid][u.code] = { line: u.line, ic_entity: u.ic_entity };
    for (const c of removals) delete nextMaps[eid][c];
    setState((s) => ({ ...s, maps: nextMaps }));
    const entry = model.entry(periodId, eid);
    const entity = entities.find((x) => x.id === eid);
    if (canEdit && entry?.values?.import) await saveEntry(eid, importToValues({ values: entry.values, imp: entry.values.import, maps: nextMaps[eid], entity, entities, model, periodId }), entry.status);
  };

  const onAction = async (action) => {
    if (action.type === "goto") { setTab(action.tab); if (action.entityId) setEntityId(action.entityId); return; }
    if (!canEdit) return;
    if (action.type === "fx") await saveFx({ ...(period.fx || {}), [action.currency]: { ...(period.fx?.[action.currency] || {}), [action.rateType]: action.value } });
    if (action.type === "map") await saveMaps(action.entityId, [{ code: action.code, name: action.name, line: action.line, ic_entity: maps[action.entityId]?.[action.code]?.ic_entity ?? analysis.resolve(periodId, action.entityId)?.rows.find((r) => r.code === action.code)?.ic ?? null }]);
    if (action.type === "confirm") {
      const rows = analysis.resolve(periodId, action.entityId)?.rows.filter((r) => r.status === "suggested") || [];
      await saveMaps(action.entityId, rows.map((r) => ({ code: r.code, name: r.name, line: r.line, ic_entity: r.ic })));
    }
    if (action.type === "apply-eliminations" && analysis.eliminations) {
      const values = model.entry(periodId, "eliminations")?.values || {};
      await saveEntry("eliminations", { ...values, bs: analysis.eliminations.bs, pl: analysis.eliminations.pl, applied_suggestion_at: new Date().toISOString() }, "loaded");
      setMessage({ type: "ok", text: "Eliminaciones sugeridas aplicadas." });
    }
  };

  const saveFx = async (fx) => {
    setMessage(null);
    const { data, error: err } = await supabase.from("consolidation_periods").update({ fx }).eq("id", periodId).select().single();
    if (err) { setMessage({ type: "error", text: err.message }); return false; }
    setState((s) => ({ ...s, periods: s.periods.map((p) => (p.id === periodId ? data : p)) }));
    return true;
  };

  const newMonth = async () => {
    const last = periods[periods.length - 1];
    const id = last ? nextPeriodId(last.id) : new Date().toISOString().slice(0, 7);
    if (!window.confirm(`¿Crear el mes de ${periodLabel(id)} para consolidar?`)) return;
    setBusy(true);
    const { error: err } = await supabase.from("consolidation_periods").insert({ id, status: "draft", fx: {} });
    if (err) setMessage({ type: "error", text: err.message });
    else { await reload(); setPeriodId(id); setTab("summary"); }
    setBusy(false);
  };

  const closeMonth = async () => {
    const critical = analysis.alerts.filter((a) => a.severity === "error");
    const pending = [...model.checklist(periodId).filter((i) => !i.ok), ...critical.map((a) => ({ label: `${a.scope}: ${a.title}` }))];
    const warning = pending.length ? `\n\nHay ${pending.length} pendientes:\n• ${pending.map((i) => i.label).join("\n• ")}\n` : "";
    if (!window.confirm(`¿Cerrar ${periodLabel(periodId)}?${warning}\nUna vez cerrado no se puede editar (solo un Super Admin puede reabrirlo).`)) return;
    const { error: err } = await supabase.from("consolidation_periods").update({ status: "closed" }).eq("id", periodId);
    if (err) setMessage({ type: "error", text: err.message }); else { await reload(); setMessage({ type: "ok", text: `${periodLabel(periodId)} quedó cerrado.` }); }
  };

  const reopen = async () => {
    if (!window.confirm(`¿Reabrir ${periodLabel(periodId)}?`)) return;
    const { error: err } = await supabase.from("consolidation_periods").update({ status: "draft" }).eq("id", periodId);
    if (err) setMessage({ type: "error", text: err.message }); else reload();
  };

  const openDoc = async (doc) => {
    const tabRef = window.open("about:blank", "_blank");
    const { data } = await supabase.storage.from("board-entity-docs").createSignedUrl(doc.path, 300, doc.content_type === "application/pdf" ? undefined : { download: doc.name });
    if (data?.signedUrl && tabRef) { tabRef.opener = null; tabRef.location.href = data.signedUrl; } else tabRef?.close();
  };

  if (loading) return <div className="board-empty-state">Cargando…</div>;
  const isHistory = Boolean(model.history(periodId));

  return (
    <div className="board-docs cons">
      <div className="board-docs-heading">
        <div>
          <div className="board-eyebrow">BOARD · CONSOLIDATED DATA</div>
          <h1>Financials</h1>
          <p>Consolidación mensual de las entidades locales en USD: tasas, estados por entidad, eliminaciones y estados consolidados.</p>
        </div>
        <div className="cons-period">
          <select value={periodId || ""} onChange={(e) => setPeriodId(e.target.value)} aria-label="Mes">
            {[...periods].reverse().map((p) => <option key={p.id} value={p.id}>{periodLabel(p.id)}{p.status === "draft" ? " · borrador" : ""}</option>)}
          </select>
          {period && <span className={`people-status is-${period.status}`}>{period.status === "draft" ? "Borrador" : "Cerrado"}</span>}
          {editable && <button className="people-secondary-button" disabled={busy} onClick={newMonth}>+ Nuevo mes</button>}
          {canEdit && <button className="admin-primary-button" onClick={closeMonth}>Cerrar mes</button>}
          {period?.status === "closed" && !isHistory && isSuperAdmin(member) && <button className="admin-link-button" onClick={reopen}>Reabrir</button>}
        </div>
      </div>

      {error && <div className="board-doc-error" role="alert">{error}</div>}
      {message && <div className={message.type === "error" ? "board-doc-error" : "admin-notice"} role="status">{message.text}</div>}

      {period && (
        <>
          <nav className="cons-tabs" aria-label="Pasos de la consolidación">
            {TABS.filter((t) => (!isHistory || ["summary", "bs", "pl"].includes(t.id)) && (!t.editOnly || editable)).map((t) => {
              const c = t.id === "alerts" ? countBy(analysis.alerts) : null;
              return (
                <button key={t.id} className={tab === t.id ? "is-active" : ""} onClick={() => setTab(t.id)}>
                  {t.label}{c && (c.error || c.warning) ? <span className={`cons-tab-badge is-${c.error ? "error" : "warning"}`}>{c.error || c.warning}</span> : null}
                </button>
              );
            })}
          </nav>

          {["summary", "bs", "pl"].includes(tab) && (
            <div className="cons-view-toggle">
              <div className="cons-map-filters" role="radiogroup" aria-label="Tipo de estados financieros">
                <button role="radio" aria-checked={view === "normal"} className={view === "normal" ? "is-active" : ""} onClick={() => setView("normal")}>Normal</button>
                <button role="radio" aria-checked={view === "adjusted"} className={view === "adjusted" ? "is-active" : ""} onClick={() => setView("adjusted")}>Adjusted</button>
              </div>
              <span className="people-muted">{view === "normal" ? "Cifras tal como las reportan las entidades." : "Ingresos mensualizados: cada mes muestra el promedio de los ingresos del año; el resto queda igual."}</span>
            </div>
          )}
          {tab === "summary" && <SummaryTab model={shown} periodId={periodId} onGo={setTab} alerts={analysis.alerts} />}
          {tab === "alerts" && !isHistory && <AlertsTab alerts={analysis.alerts} onAction={onAction} editable={canEdit} />}
          {tab === "fx" && !isHistory && <FxTab key={periodId} period={period} currencies={currencies} editable={canEdit} onSave={saveFx} />}
          {tab === "entities" && !isHistory && (
            <>
              <div className="cons-entity-picker">
                {included.map((e) => {
                  const st = model.entry(periodId, e.id)?.status;
                  return (
                    <button key={e.id} className={entityId === e.id ? "is-active" : ""} onClick={() => setEntityId(e.id)}>
                      <b>{e.name}</b><span>{e.currency} · {st === "loaded" ? "cargada ✓" : "pendiente"}</span>
                    </button>
                  );
                })}
              </div>
              {entityId && (
                <EntityTab
                  key={`${periodId}-${entityId}`} model={model} periodId={periodId} entity={entities.find((e) => e.id === entityId)} entities={entities} editable={canEdit} boardEditable={editable} onSave={saveEntry}
                  maps={maps[entityId] || {}} resolved={analysis.resolve(periodId, entityId)} member={member} onMap={(rows) => saveMaps(entityId, rows)} />
              )}
            </>
          )}
          {tab === "eliminations" && !isHistory && <EliminationsTab model={model} periodId={periodId} editable={canEdit} onSave={saveEntry} suggestion={analysis.eliminations} entities={entities} />}
          {tab === "bs" && <BalanceTab model={shown} periodId={periodId} entities={included} />}
          {tab === "pl" && <ResultsTab model={withTax} periods={periods} entities={entities} periodId={periodId} />}
          {tab === "erp" && editable && !isHistory && (
            <ErpConnectionsTab model={model} periodId={periodId} periodName={periodLabel(periodId)} entities={entities} maps={maps} editable={canEdit} member={member} onSave={saveEntry} />
          )}
        </>
      )}
      {!periods.length && <div className="board-empty-state">No hay meses. {editable ? "Crea el primero con + Nuevo mes." : ""}</div>}

      {docs.length > 0 && (
        <section className="cons-card cons-docs">
          <h3>Documentos del grupo</h3>
          <ul className="people-docs">
            {docs.map((d) => (
              <li key={d.id}>
                <span className="people-doc-kind is-other">{d.category}</span>
                <button className="people-doc-name" onClick={() => openDoc(d)}>{d.name}</button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
