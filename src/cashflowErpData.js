// Cashflow ← accounting actuals: reads the cashflow_erp_* tables (written by the Netlify sync functions) and runs
// «Sincronizar ahora» step by step through netlify/functions/cashflow-erp-sync.mjs.
import { useCallback, useEffect, useState } from "react";
import { supabase } from "./supabaseClient";
import { buildActuals } from "./erpActuals";

const MISSING_TABLE = /cashflow_erp_|does not exist|schema cache|PGRST205|42P01/i;

async function selectAll(table, build) {
  const { data, error } = await build(supabase.from(table).select("*"));
  if (error) throw error;
  return data || [];
}

/** Loads the stored actuals; { actuals, invoices, runs, loading, error, missing, reload }. */
export function useErpData(enabled) {
  const [data, setData] = useState({ actuals: null, invoices: [], runs: [], rows: [], docs: [], docsMissing: false });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [missing, setMissing] = useState(false);

  const reload = useCallback(async () => {
    if (!enabled) return;
    setLoading(true); setError(null);
    try {
      const [rows, fx, invoices, runs] = await Promise.all([
        selectAll("cashflow_erp_months", (q) => q.gte("period_id", "2025-12")),
        selectAll("cashflow_erp_fx", (q) => q),
        selectAll("cashflow_erp_invoices", (q) => q),
        selectAll("cashflow_erp_runs", (q) => q.order("started_at", { ascending: false }).limit(10)),
      ]);
      // Uploaded CONTPAQi documents (list only; the detail is read on demand). A missing table only hides the section.
      let docs = [], docsMissing = false;
      try { docs = await selectAll("cashflow_erp_documents", (q) => q.select("entity_id,period_id,kind,file,summary,uploaded_by,uploaded_at").order("period_id", { ascending: false })); }
      catch (e) { if (MISSING_TABLE.test(`${e?.message || ""} ${e?.code || ""}`)) docsMissing = true; else throw e; }
      setData({ actuals: rows.length ? buildActuals({ rows, fx }) : null, invoices, runs, rows, docs, docsMissing });
      setMissing(false);
    } catch (e) {
      const text = `${e?.message || ""} ${e?.code || ""}`;
      if (MISSING_TABLE.test(text)) setMissing(true);
      else setError(e?.message || String(e));
    } finally { setLoading(false); }
  }, [enabled]);

  useEffect(() => { reload(); }, [reload]);
  return { ...data, loading, error, missing, reload };
}

async function callSync(payload) {
  const { data } = await supabase.auth.getSession();
  const token = data?.session?.access_token;
  if (!token) throw new Error("La sesión expiró: vuelve a iniciar sesión.");
  const response = await fetch("/.netlify/functions/cashflow-erp-sync", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Error ${response.status}`);
  return body;
}

/** Runs a full sync; onProgress({ done, total, entry }) after each step. Returns the log. */
export async function runErpSync(onProgress) {
  const { runId, steps } = await callSync({ action: "plan" });
  const log = [];
  onProgress?.({ done: 0, total: steps.length, entry: null });
  for (let i = 0; i < steps.length; i++) {
    let entry;
    try { entry = await callSync({ action: "step", runId, step: steps[i] }); } catch (e) { entry = { step: steps[i].kind, ok: false, error: e.message }; }
    log.push(entry);
    onProgress?.({ done: i + 1, total: steps.length, entry });
  }
  await callSync({ action: "finish", runId }).catch(() => null);
  return log;
}

async function callFunction(name, payload) {
  const { data } = await supabase.auth.getSession();
  const token = data?.session?.access_token;
  if (!token) throw new Error("La sesión expiró: vuelve a iniciar sesión.");
  const response = await fetch(`/.netlify/functions/${name}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || (response.status === 413 ? "El archivo es demasiado grande." : `Error ${response.status}`));
  return body;
}

const toBase64 = async (file) => {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};

/** Uploads a CONTPAQi document of an entity's month (the server reads it and recomputes the month figures). */
export async function uploadErpDocument({ entityId, periodId, kind, files }) {
  const list = [];
  for (const f of files) list.push({ fileName: f.name, contentBase64: await toBase64(f) });
  return callFunction("cashflow-erp-documents", { action: "upload", entityId, periodId, kind, files: list });
}

export const deleteErpDocument = ({ entityId, periodId, kind }) => callFunction("cashflow-erp-documents", { action: "delete", entityId, periodId, kind });

/** Detail (accounts, movements or journal entries) of one uploaded document. */
export async function loadErpDocument({ entityId, periodId, kind }) {
  const { data, error } = await supabase.from("cashflow_erp_documents").select("*").eq("entity_id", entityId).eq("period_id", periodId).eq("kind", kind).maybeSingle();
  if (error) throw error;
  return data;
}
