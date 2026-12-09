import React, { useEffect, useRef, useState } from "react";
import "./assistant.css";
import { supabase } from "./supabaseClient";
import { useMember, canView } from "./access";

// Floating assistant: questions about the modules the member can see (netlify/functions/assistant.mjs).
// The conversation (Claude API message format) lives only in this component and is sent with each request.

const TOOL_LABELS = {
  cashflow_resumen: "resumen de caja", cashflow_mensual: "flujo mensual", cashflow_facturas: "facturas",
  cashflow_clientes: "Master Clients", cashflow_egresos: "Outflow Schedule", cashflow_cartera: "AR Aging",
  cashflow_inversiones: "inversiones", cashflow_contabilidad: "Contabilidad (ERP)",
  board_tareas_serie_a: "Series A Tasks", board_documentos_legales: "documentos legales", board_cap_table: "Cap Table",
  board_financials: "Financials", board_financials_serie: "Financials", board_kpis_mrr: "KPIs", board_esop: "ESOP",
  board_documentos_entidades: "documentos de entidades", board_documentos_xeles: "Documentos Xeles",
};

async function callAssistant(messages) {
  const { data } = await supabase.auth.getSession();
  const token = data?.session?.access_token;
  if (!token) throw new Error("Tu sesión expiró. Vuelve a iniciar sesión.");
  const response = await fetch("/.netlify/functions/assistant", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ messages }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Error ${response.status}`);
  return body;
}

/** Inline **bold**. */
function inline(text) {
  return text.split(/(\*\*[^*]+\*\*)/g).map((part, i) => (part.startsWith("**") && part.endsWith("**") ? <b key={i}>{part.slice(2, -2)}</b> : part));
}

/** Paragraphs and "- " bullet lists. */
function RichText({ text }) {
  const blocks = [];
  let list = null;
  text.split("\n").forEach((line, i) => {
    const bullet = line.match(/^\s*[-•*]\s+(.*)$/);
    if (bullet) {
      if (!list) { list = []; blocks.push({ list }); }
      list.push(bullet[1]);
    } else {
      list = null;
      if (line.trim()) blocks.push({ p: line.replace(/^#+\s*/, ""), key: i });
    }
  });
  return blocks.map((b, i) => (b.list
    ? <ul key={i}>{b.list.map((item, j) => <li key={j}>{inline(item)}</li>)}</ul>
    : <p key={i}>{inline(b.p)}</p>));
}

/** Bubbles to show from the API conversation. */
function toBubbles(messages) {
  const out = [];
  for (const m of messages) {
    if (m.role === "user") {
      if (typeof m.content === "string") out.push({ kind: "user", text: m.content });
      continue;
    }
    for (const b of m.content || []) {
      if (b.type === "text" && b.text.trim()) out.push({ kind: "assistant", text: b.text });
      if (b.type === "tool_use") out.push({ kind: "tool", text: `Consultando ${TOOL_LABELS[b.name] || b.name}…` });
    }
  }
  return out;
}

export default function Assistant() {
  const member = useMember();
  const allowed = canView(member, "cashflow") || canView(member, "board");
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const listRef = useRef(null);

  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight;
  }, [messages, busy, open]);

  if (!allowed) return null;

  const scope = [canView(member, "cashflow") && "Cashflow", canView(member, "board") && "Board"].filter(Boolean).join(" y ");

  const send = async (e) => {
    e?.preventDefault();
    const question = input.trim();
    if (!question || busy) return;
    const before = messages;
    let convo = [...messages, { role: "user", content: question.slice(0, 4000) }];
    setMessages(convo); setInput(""); setBusy(true); setError(null);
    try {
      let done = false;
      for (let i = 0; i < 6 && !done; i++) {
        const result = await callAssistant(convo);
        convo = result.messages;
        setMessages(convo);
        if (result.notice) setError(result.notice);
        done = Boolean(result.done);
      }
      if (!done) throw new Error("El asistente no alcanzó a terminar la respuesta; intenta con una pregunta más concreta.");
    } catch (err) {
      setError(err.message);
      // Go back to the conversation before this question (a half-finished turn would be invalid); keep it to retry.
      setMessages(before);
      setInput(question);
    } finally { setBusy(false); }
  };

  const reset = () => { setMessages([]); setError(null); setInput(""); };
  const bubbles = toBubbles(messages);

  return (
    <>
      {!open && <button className="assistant-fab" onClick={() => setOpen(true)} title="Preguntar al asistente">✦ Preguntar</button>}
      {open && (
        <div className="assistant-panel" role="dialog" aria-label="Asistente">
          <div className="assistant-head">
            <div>
              <div className="assistant-title">Asistente</div>
              <div className="assistant-scope">Responde con la información de {scope} · solo lectura</div>
            </div>
            <div className="assistant-actions">
              {messages.length > 0 && <button onClick={reset} disabled={busy} title="Nueva conversación">Nueva</button>}
              <button onClick={() => setOpen(false)} title="Cerrar">×</button>
            </div>
          </div>
          <div className="assistant-list" ref={listRef}>
            {!bubbles.length && (
              <div className="assistant-empty">
                Pregunta, por ejemplo:
                <ul>
                  {canView(member, "cashflow") && <li>¿Cuál es el runway actual?</li>}
                  {canView(member, "cashflow") && <li>¿Qué facturas están vencidas?</li>}
                  {canView(member, "board") && <li>¿Qué tareas de la Serie A vencen este mes?</li>}
                  {canView(member, "board") && <li>¿Cuál fue la utilidad neta consolidada del último mes?</li>}
                </ul>
              </div>
            )}
            {bubbles.map((b, i) => (
              <div key={i} className={`assistant-msg is-${b.kind}`}>
                {b.kind === "assistant" ? <RichText text={b.text} /> : b.text}
              </div>
            ))}
            {busy && <div className="assistant-msg is-tool">Pensando…</div>}
            {error && <div className="assistant-error">{error}</div>}
          </div>
          <form className="assistant-form" onSubmit={send}>
            <textarea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) send(e); }}
              placeholder="Escribe tu pregunta…"
              rows={2}
              maxLength={4000}
              disabled={busy}
            />
            <button type="submit" disabled={busy || !input.trim()}>Enviar</button>
          </form>
        </div>
      )}
    </>
  );
}
