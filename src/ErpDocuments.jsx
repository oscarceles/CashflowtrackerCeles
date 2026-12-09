// Board → Financials → Entidades → Xeles: accounting documents of the entities without an ERP API (Xeles, CONTPAQi),
// balanza and auxiliar per month, estado de posición financiera (one file with every month) and diario y pólizas.
// Files are read on the server (netlify/functions/cashflow-erp-documents.mjs, src/contpaqDocs.js) and stored in
// public.cashflow_erp_documents; balanza › auxiliar › posición give Xeles's month figures in Financials (the entity's
// statements, applied by Consolidation.jsx) and in Cashflow.

import React, { useCallback, useEffect, useRef, useState } from "react";
import { supabase } from "./supabaseClient";
import { deleteErpDocument, loadErpDocument, uploadErpDocument } from "./cashflowErpData";
import { DOC_ENTITIES, DOC_KINDS, FIGURES_ORDER } from "./contpaqDocs";

const C = { ink: "#0f172a", sub: "#647084", line: "#e2e8f0", soft: "#f8fafc", active: "#eef2f7", blue: "#1d4ed8", green: "#15803d", amber: "#b45309", red: "#b91c1c", mono: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" };
const th = { textAlign: "left", padding: "7px 10px", fontSize: 11, textTransform: "uppercase", letterSpacing: 0.4, color: C.sub, borderBottom: `1px solid ${C.line}`, whiteSpace: "nowrap", position: "sticky", top: 0, background: "#fff", zIndex: 1 };
const thN = { ...th, textAlign: "right" };
const td = { padding: "6px 10px", fontSize: 13, borderBottom: `1px solid ${C.line}`, whiteSpace: "nowrap", color: C.ink, verticalAlign: "top" };
const tdN = { ...td, fontFamily: C.mono, textAlign: "right" };
const MONTHS = ["Ene", "Feb", "Mar", "Abr", "May", "Jun", "Jul", "Ago", "Sep", "Oct", "Nov", "Dic"];
const monthLabel = (id) => `${MONTHS[+id.slice(5) - 1]} ${id.slice(0, 4)}`;
const fmtD = (s) => (s ? `${s.slice(8, 10)}-${MONTHS[+s.slice(5, 7) - 1]}-${s.slice(2, 4)}` : "—");
const when = (iso) => (iso ? new Date(iso).toLocaleString("es-CO", { dateStyle: "medium", timeStyle: "short" }) : "—");
const fmtMx = (n) => (n == null ? "—" : Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const norm = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const nextPeriod = (id) => { const [y, m] = id.split("-").map(Number); return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`; };
const currentPeriod = () => new Date().toISOString().slice(0, 7);
const FIRST = "2026-01";
const MISSING_TABLE = /cashflow_erp_documents|does not exist|schema cache|PGRST205|42P01/i;

const docKind = (id) => DOC_KINDS.find((k) => k.id === id);
const docLine = (kind, s = {}) => {
  if (!s) return "";
  if (kind === "polizas") return `${s.entries} pólizas · ${s.lines} líneas${s.unbalanced ? ` · ${s.unbalanced} descuadradas` : ""}`;
  if (kind === "auxiliar") return `${s.leaves} cuentas · ${s.movementsInMonth ?? s.movements} mov. del mes`;
  return `${s.leaves} cuentas${Math.abs(s.trialDifference || 0) > 1 ? " · no cuadra" : ""}${s.unmapped ? ` · ${s.unmapped} sin asignar` : ""}`;
};

function useDocs() {
  const [state, setState] = useState({ docs: [], missing: false, error: null, loading: true });
  const reload = useCallback(async () => {
    const { data, error } = await supabase.from("cashflow_erp_documents")
      .select("entity_id,period_id,kind,file,summary,uploaded_by,uploaded_at").order("period_id", { ascending: false });
    if (error) {
      const missing = MISSING_TABLE.test(`${error.message || ""} ${error.code || ""}`);
      setState({ docs: [], missing, error: missing ? null : error.message, loading: false });
    } else setState({ docs: data || [], missing: false, error: null, loading: false });
  }, []);
  useEffect(() => { reload(); }, [reload]);
  return { ...state, reload };
}

function DocDetail({ doc, others, onClose }) {
  const periodId = doc.period_id;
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
  const isEntries = doc.kind === "polizas";
  const ledger = others.find((d) => d.kind === "balanza") || others.find((d) => d.kind === "auxiliar");
  const more = (n) => n > limit && <div style={{ marginTop: 8 }}><button className="people-secondary-button" onClick={() => setLimit((x) => x + 500)}>Mostrar más ({n - limit} restantes)</button></div>;
  const stats = { display: "flex", gap: 16, flexWrap: "wrap", fontSize: 13, margin: "4px 0 10px" };
  const box = { overflow: "auto", maxHeight: 520, border: `1px solid ${C.line}`, borderRadius: 6 };

  let body;
  if (error) body = <div className="board-doc-error">{error}</div>;
  else if (!data) body = <div style={{ color: C.sub, fontSize: 13 }}>Cargando…</div>;
  else if (isEntries) {
    const entries = (data.entries || []).filter((e) => (!onlyMonth || !e.date || e.date.slice(0, 7) === periodId)
      && match(e.concept, e.number, e.type, ...e.lines.flatMap((l) => [l.account, l.name, l.concept, l.ref])));
    body = (
      <>
        <div style={stats}>
          {Object.entries(s.byType || {}).map(([t, n]) => <div key={t}>{t}: <b>{n}</b></div>)}
          <div>Cargos: <b style={{ fontFamily: C.mono }}>{fmtMx(s.debit)}</b></div>
          <div>Abonos: <b style={{ fontFamily: C.mono }}>{fmtMx(s.credit)}</b></div>
          <div style={{ color: s.unbalanced ? C.red : C.green }}>{s.unbalanced ? `⚠ ${s.unbalanced} pólizas descuadradas` : "✓ Todas las pólizas cuadran"}</div>
          {s.outsideMonth > 0 && <div style={{ color: C.amber }}>{s.outsideMonth} pólizas de otros meses en el archivo</div>}
          {ledger?.summary?.debit != null && (
            <div title="Cargos de las cuentas de detalle de la balanza o el auxiliar del mismo mes">
              Cargos {docKind(ledger.kind).label.toLowerCase()}: <b style={{ fontFamily: C.mono }}>{fmtMx(ledger.summary.debit)}</b>
              {Math.abs(ledger.summary.debit - s.debit) > 1 ? <span style={{ color: C.amber }}> (dif. {fmtMx(ledger.summary.debit - s.debit)})</span> : <span style={{ color: C.green }}> ✓</span>}
            </div>
          )}
        </div>
        <div style={box}>
          <table style={{ borderCollapse: "collapse", width: "100%" }}>
            <thead><tr><th style={th}>Fecha</th><th style={th}>Tipo</th><th style={th}>Número</th><th style={th}>Concepto</th><th style={thN}>Cargos</th><th style={thN}>Abonos</th><th style={th}></th></tr></thead>
            <tbody>
              {entries.slice(0, limit).map((e, i) => {
                const key = `${e.date}|${e.type}|${e.number}|${i}`;
                const off = Math.abs(e.debit - e.credit) > 0.01;
                return (
                  <React.Fragment key={key}>
                    <tr style={{ cursor: "pointer" }} onClick={() => setOpen((o) => ({ ...o, [key]: !o[key] }))}>
                      <td style={td}>{open[key] ? "▾ " : "▸ "}{fmtD(e.date)}</td><td style={td}>{e.type || "—"}</td><td style={{ ...td, fontFamily: C.mono }}>{e.number || "—"}</td>
                      <td style={{ ...td, whiteSpace: "normal", minWidth: 220 }}>{e.concept || e.lines[0]?.concept || "—"}</td>
                      <td style={tdN}>{fmtMx(e.debit)}</td><td style={tdN}>{fmtMx(e.credit)}</td>
                      <td style={{ ...td, color: off ? C.red : C.green }}>{off ? `⚠ ${fmtMx(e.debit - e.credit)}` : "✓"}</td>
                    </tr>
                    {open[key] && e.lines.map((l, j) => (
                      <tr key={j} style={{ background: C.soft }}>
                        <td style={{ ...td, paddingLeft: 26, fontFamily: C.mono, fontSize: 12 }} colSpan={2}>{l.account}</td>
                        <td style={{ ...td, fontSize: 12, whiteSpace: "normal" }} colSpan={2}>{l.name}{l.concept && l.concept !== e.concept ? <span style={{ color: C.sub }}> · {l.concept}</span> : null}{l.ref ? <span style={{ color: C.sub }}> · ref. {l.ref}</span> : null}</td>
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
        {more(entries.length)}
      </>
    );
  } else {
    const accounts = (data.import?.accounts || []).filter((a) => match(a.code, a.name, a.group));
    const movesBy = Object.fromEntries((data.movements || []).map((a) => [a.account, a]));
    const statement = doc.kind === "posicion";
    body = (
      <>
        <div style={stats}>
          <div>Cuentas: <b>{s.accounts}</b> ({s.leaves} de detalle)</div>
          {!statement && <><div>Cargos: <b style={{ fontFamily: C.mono }}>{fmtMx(s.debit)}</b></div><div>Abonos: <b style={{ fontFamily: C.mono }}>{fmtMx(s.credit)}</b></div></>}
          <div style={{ color: Math.abs(s.trialDifference || 0) > 1 ? C.red : C.green }}>{Math.abs(s.trialDifference || 0) > 1 ? `⚠ Diferencia ${fmtMx(s.trialDifference)}` : "✓ Cuadra"}</div>
          {s.cash != null && <div>Bancos: <b style={{ fontFamily: C.mono }}>{fmtMx(s.cash)}</b> MXN</div>}
          {s.unmapped > 0 && <div style={{ color: C.amber }} title="Cuentas sin línea sugerida ni asignada: no suman en las cifras del mes. Se asignan en la pestaña Entidades.">{s.unmapped} cuentas sin asignar</div>}
          {s.basis && !statement && <div style={{ color: C.sub }}>Resultados: {s.basis === "ytd" ? "acumulados del año" : "del mes"}</div>}
          {statement && <div style={{ color: s.withPl ? C.green : C.sub }}>{s.withPl ? "✓ Con estado de resultados" : "Solo balance (sin estado de resultados)"}</div>}
        </div>
        <div style={box}>
          <table style={{ borderCollapse: "collapse", width: "100%" }}>
            <thead><tr><th style={th}>Cuenta</th><th style={th}>Nombre</th>{!statement && <><th style={thN}>Saldo inicial</th><th style={thN}>Cargos</th><th style={thN}>Abonos</th></>}<th style={thN}>Saldo final</th></tr></thead>
            <tbody>
              {accounts.slice(0, limit).map((a) => {
                const mv = movesBy[a.code];
                const list = mv ? mv.movements.filter((m) => !onlyMonth || m.date.slice(0, 7) === periodId) : [];
                return (
                  <React.Fragment key={a.code}>
                    <tr style={{ cursor: mv ? "pointer" : "default", fontWeight: a.leaf ? 400 : 650 }} onClick={() => mv && setOpen((o) => ({ ...o, [a.code]: !o[a.code] }))}>
                      <td style={{ ...td, fontFamily: C.mono, fontSize: 12 }}>{mv ? (open[a.code] ? "▾ " : "▸ ") : ""}{statement ? "" : a.code}</td>
                      <td style={{ ...td, whiteSpace: "normal", minWidth: 200 }}>{a.name}{mv ? <span style={{ color: C.sub, fontSize: 12 }}> · {list.length} mov.</span> : null}</td>
                      {!statement && <><td style={tdN}>{fmtMx(a.opening)}</td><td style={tdN}>{fmtMx(a.debit)}</td><td style={tdN}>{fmtMx(a.credit)}</td></>}
                      <td style={tdN}>{fmtMx(a.balance)}</td>
                    </tr>
                    {open[a.code] && list.map((m, j) => (
                      <tr key={j} style={{ background: C.soft }}>
                        <td style={{ ...td, paddingLeft: 26, fontSize: 12 }}>{fmtD(m.date)}</td>
                        <td style={{ ...td, fontSize: 12, whiteSpace: "normal" }}>{m.type} {m.number} · {m.concept}{m.ref ? <span style={{ color: C.sub }}> · ref. {m.ref}</span> : null}</td>
                        <td style={td}></td><td style={{ ...tdN, fontSize: 12 }}>{m.debit ? fmtMx(m.debit) : ""}</td><td style={{ ...tdN, fontSize: 12 }}>{m.credit ? fmtMx(m.credit) : ""}</td>
                        <td style={{ ...tdN, fontSize: 12, color: C.sub }}>{m.balance != null ? fmtMx(m.balance) : ""}</td>
                      </tr>
                    ))}
                  </React.Fragment>
                );
              })}
              {!accounts.length && <tr><td style={td} colSpan={6}>Sin cuentas con ese filtro.</td></tr>}
            </tbody>
          </table>
        </div>
        {more(accounts.length)}
      </>
    );
  }

  return (
    <section className="cons-card">
      <div style={{ display: "flex", justifyContent: "space-between", gap: 10, flexWrap: "wrap", alignItems: "center", marginBottom: 6 }}>
        <div>
          <h3 style={{ marginBottom: 2 }}>{docKind(doc.kind).long} · {monthLabel(doc.period_id)}</h3>
          <div style={{ fontSize: 12, color: C.sub }}>{doc.file} · subido por {doc.uploaded_by} el {when(doc.uploaded_at)}</div>
        </div>
        <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          {(isEntries || doc.kind === "auxiliar") && <label style={{ fontSize: 12.5, display: "flex", gap: 6, alignItems: "center" }}><input type="checkbox" checked={onlyMonth} onChange={(e) => setOnlyMonth(e.target.checked)} />Solo {monthLabel(periodId)}</label>}
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={isEntries ? "Buscar cuenta, concepto, número…" : "Buscar cuenta o nombre…"}
            style={{ padding: "6px 10px", border: `1px solid ${C.line}`, borderRadius: 6, fontSize: 13, minWidth: 220 }} />
          <button className="people-secondary-button" onClick={onClose}>Cerrar</button>
        </div>
      </div>
      {body}
    </section>
  );
}

/**
 * Panel of Board → Financials → Entidades → Xeles. editable: edit access to Board. periodId: month selected in
 * Financials. onChanged({ periodIds, kind }): called after an upload or a delete, so the entity can take the figures.
 */
export default function ErpDocumentsTab({ editable, periodId: selectedPeriod, entities, onChanged }) {
  const { docs: all, missing, error, reload } = useDocs();
  const entityId = DOC_ENTITIES[0];
  const entity = entities.find((e) => e.id === entityId);
  const short = entity?.name?.split(/[ ,]/)[0] || "Xeles";
  const months = [];
  for (let p = FIRST; p <= currentPeriod(); p = nextPeriod(p)) months.push(p);
  months.reverse();
  const [periodId, setPeriodId] = useState(months.includes(selectedPeriod) ? selectedPeriod : months[0]);
  useEffect(() => { if (months.includes(selectedPeriod)) setPeriodId(selectedPeriod); }, [selectedPeriod]);
  const [kind, setKind] = useState("balanza");
  const [files, setFiles] = useState([]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  const [view, setView] = useState(null);
  const inputRef = useRef(null);
  const docs = all.filter((d) => d.entity_id === entityId);
  const docOf = (mk, k) => docs.find((d) => d.period_id === mk && d.kind === k);
  const def = docKind(kind);
  const clearFiles = () => { setFiles([]); if (inputRef.current) inputRef.current.value = ""; };

  const upload = async () => {
    if (!files.length) return;
    setBusy(true); setMsg(null);
    try {
      const res = await uploadErpDocument({ entityId, periodId: def.allMonths ? null : periodId, kind, files });
      if (def.allMonths) {
        const list = res.months || [];
        const withPl = list.filter((m) => m.summary?.withPl).length;
        setMsg({ ok: true, text: `Posición financiera cargada para ${list.length} ${list.length === 1 ? "mes" : "meses"} (${list.map((m) => monthLabel(m.periodId)).join(", ")}).${withPl ? ` Con estado de resultados en ${withPl}.` : " Sin estado de resultados: dan bancos e inversión capitalizada; ingresos y egresos salen de la balanza, el auxiliar o Financials."}${res.skipped?.length ? ` No se pudieron leer: ${res.skipped.join("; ")}.` : ""}` });
        clearFiles();
        await reload();
        if (list.length) { const last = list[list.length - 1].periodId; setPeriodId(last); setView({ period_id: last, kind }); }
        onChanged?.({ periodIds: list.map((m) => m.periodId), kind, uploaded: true });
      } else {
        setMsg({ ok: true, text: `${def.label} de ${monthLabel(periodId)} cargado: ${docLine(kind, res.summary)}.${res.figuresFrom ? ` Las cifras del mes de ${short} salen de: ${docKind(res.figuresFrom).label}.` : ""}` });
        clearFiles();
        await reload();
        setView({ period_id: periodId, kind });
        onChanged?.({ periodIds: [periodId], kind, uploaded: true });
      }
    } catch (e) { setMsg({ ok: false, text: e.message }); }
    setBusy(false);
  };
  const remove = async (d) => {
    if (!window.confirm(`¿Borrar ${docKind(d.kind).long} de ${monthLabel(d.period_id)}?`)) return;
    setBusy(true); setMsg(null);
    try {
      await deleteErpDocument({ entityId, periodId: d.period_id, kind: d.kind });
      await reload();
      if (view?.period_id === d.period_id && view?.kind === d.kind) setView(null);
      onChanged?.({ periodIds: [d.period_id], kind: d.kind, uploaded: false });
    } catch (e) { setMsg({ ok: false, text: e.message }); }
    setBusy(false);
  };
  const viewing = view && docOf(view.period_id, view.kind);
  const shownMonths = months.filter((mk) => docs.some((d) => d.period_id === mk) || mk === periodId || months.indexOf(mk) < 3);
  const select = { padding: "6px 8px", border: `1px solid ${C.line}`, borderRadius: 6, fontSize: 13, background: "#fff" };

  return (
    <div>
      <section className="cons-card">
        <h3>Documentos contables de {short} (CONTPAQi)</h3>
        <p className="admin-note" style={{ marginTop: 0 }}>
          CONTPAQi no tiene API: sube los reportes exportados a Excel (.xlsx) o .csv (el .xls antiguo no se lee). La <b>balanza</b> y el <b>auxiliar</b> se suben por mes.
          El <b>estado de posición financiera</b> es un solo archivo con todos los meses acumulados (una hoja por mes): se toma cada mes de ahí; si se agrega el estado de
          resultados con una columna por mes (ER 12 periodos), también los ingresos y egresos. <b>De aquí salen las cifras de {short}</b>: balanza › auxiliar › posición
          (esta última solo si trae el estado de resultados) dan el balance y los resultados de la entidad en Financials y las cifras del mes en Cashflow → Contabilidad.
          <b>Diario y pólizas</b> es un archivo por mes para consulta, con el detalle de cada póliza. Subir otro archivo del mismo tipo reemplaza los meses que trae.
        </p>
        {missing ? (
          <div className="board-doc-error">Falta la tabla <code>cashflow_erp_documents</code>: un administrador debe ejecutar <code>supabase/cashflow-erp-documents.sql</code> en el SQL Editor de Supabase.</div>
        ) : (
          <>
            {error && <div className="board-doc-error">{error}</div>}
            {editable && (
              <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center", marginTop: 4 }}>
                {def.allMonths
                  ? <span style={{ fontSize: 12.5, color: C.sub }}>Todos los meses del archivo</span>
                  : <select value={periodId} onChange={(e) => setPeriodId(e.target.value)} style={select}>{months.map((mk) => <option key={mk} value={mk}>{monthLabel(mk)}</option>)}</select>}
                <select value={kind} onChange={(e) => { setKind(e.target.value); clearFiles(); }} style={select}>{DOC_KINDS.map((k) => <option key={k.id} value={k.id}>{k.long}</option>)}</select>
                <input ref={inputRef} type="file" accept=".xlsx,.xlsm,.csv,.tsv,.txt" multiple={Boolean(def.multi)} onChange={(e) => setFiles([...e.target.files].slice(0, def.multi ? 2 : 1))} style={{ fontSize: 13 }} />
                <button className="admin-primary-button" onClick={upload} disabled={busy || !files.length}>{busy ? "Procesando…" : !def.allMonths && docOf(periodId, kind) ? "Reemplazar" : "Subir"}</button>
              </div>
            )}
            {msg && <div className={msg.ok ? "admin-notice" : "board-doc-error"} role="status" style={{ marginTop: 10 }}>{msg.text}</div>}
            <div style={{ overflow: "auto", marginTop: 12 }}>
              <table style={{ borderCollapse: "collapse", width: "100%" }}>
                <thead><tr><th style={th}>Mes</th>{DOC_KINDS.map((k) => <th key={k.id} style={th}>{k.label}</th>)}<th style={th}>Cifras del mes</th></tr></thead>
                <tbody>
                  {shownMonths.map((mk) => {
                    const figures = FIGURES_ORDER.find((k) => docOf(mk, k));
                    return (
                      <tr key={mk} style={{ background: mk === periodId ? C.soft : undefined }}>
                        <td style={{ ...td, fontWeight: 600 }}>{monthLabel(mk)}</td>
                        {DOC_KINDS.map((k) => {
                          const d = docOf(mk, k.id);
                          const active = view?.period_id === mk && view?.kind === k.id;
                          return (
                            <td key={k.id} style={{ ...td, whiteSpace: "normal", minWidth: 130, background: active ? C.active : undefined }}>
                              {d ? (
                                <div style={{ display: "flex", gap: 6, alignItems: "flex-start" }}>
                                  <button onClick={() => setView(active ? null : { period_id: mk, kind: k.id })} title={d.file}
                                    style={{ all: "unset", cursor: "pointer", fontSize: 12, color: C.blue }}>✓ {docLine(k.id, d.summary)}</button>
                                  {editable && <button onClick={() => remove(d)} disabled={busy} title="Borrar" style={{ all: "unset", cursor: "pointer", color: C.sub, fontSize: 12 }}>✕</button>}
                                </div>
                              ) : <span style={{ color: C.sub, fontSize: 12 }}>—</span>}
                            </td>
                          );
                        })}
                        <td style={{ ...td, fontSize: 12, color: figures ? C.green : C.sub }}>{figures ? `✓ ${docKind(figures).label}` : "—"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}
      </section>
      {viewing && <DocDetail doc={viewing} others={docs.filter((d) => d.period_id === viewing.period_id && d.kind !== viewing.kind)} onClose={() => setView(null)} />}
    </div>
  );
}
