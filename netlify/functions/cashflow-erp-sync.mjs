// Cashflow → Contabilidad → «Sincronizar ahora». The browser asks for the plan and then runs each step in its own
// request (each one stays within the function time limit), showing progress. Needs edit access to Cashflow.
// The same steps run every day from cashflow-erp-daily.mjs. Bundled with esbuild (netlify.toml) because it
// imports the importer from src/.

import erp from "../lib/erp.cjs";
import { appendRun, isStep, loadContext, planSteps, runStep, startRun } from "../lib/cashflowSync.mjs";

const { jsonResponse, readBody, moduleAccess, makeDb, authenticate, supabaseEnv, ErpError } = erp;

export const handler = async (event) => {
  const { url, anonKey, serviceKey } = supabaseEnv();
  if (!url || !anonKey || !serviceKey) return jsonResponse(503, { error: "ERP service is not configured" });
  if (event.httpMethod !== "POST") return jsonResponse(405, { error: "Method not allowed" });
  const db = makeDb(url, serviceKey);
  let body = {};
  try {
    const auth = await authenticate(event, db, anonKey, url);
    if (auth.error) return auth.error;
    if (moduleAccess(auth.member, "cashflow") !== "edit") return jsonResponse(403, { error: "Se necesita acceso de edición a Cashflow para sincronizar con la contabilidad." });
    body = readBody(event);
    const runId = Number(body.runId);

    if (body.action === "plan") {
      const steps = await planSteps(db);
      const run = await startRun(db, "manual", auth.email, steps);
      return jsonResponse(200, { runId: run.id, steps });
    }
    if (body.action === "step") {
      if (!Number.isInteger(runId) || runId <= 0) return jsonResponse(400, { error: "Sincronización inválida" });
      if (!isStep(body.step)) return jsonResponse(400, { error: "Paso inválido" });
      const ctx = await loadContext(db);
      const entry = await runStep(db, ctx, body.step, auth.email);
      await appendRun(db, runId, [entry]);
      return jsonResponse(200, entry);
    }
    if (body.action === "finish") {
      if (!Number.isInteger(runId) || runId <= 0) return jsonResponse(400, { error: "Sincronización inválida" });
      await appendRun(db, runId, [], true);
      return jsonResponse(200, { finished: true });
    }
    return jsonResponse(400, { error: "Unknown action" });
  } catch (e) {
    console.error(`[cashflow-erp-sync] ${body?.action || ""}: ${e instanceof ErpError ? `${e.status} ${e.message}` : e?.stack || e}`);
    if (e instanceof ErpError) return jsonResponse(e.status, { error: e.message });
    return jsonResponse(502, { error: "La sincronización con la contabilidad no está disponible." });
  }
};
