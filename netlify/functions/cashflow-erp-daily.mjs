// Daily Cashflow ← accounting sync (scheduled in netlify.toml; scheduled functions cannot be called by URL in
// production). Runs the same steps as «Sincronizar ahora» within the 30-second limit of scheduled functions:
// Financials, invoices and collections, the current and previous ERP month, then missing months while time remains.

import erp from "../lib/erp.cjs";
import { appendRun, loadContext, planSteps, runStep, startRun } from "../lib/cashflowSync.mjs";

const BUDGET_MS = 24_000;

export const handler = async () => {
  const started = Date.now();
  const { url, serviceKey } = erp.supabaseEnv();
  if (!url || !serviceKey) { console.error("[cashflow-erp-daily] Supabase is not configured"); return { statusCode: 503 }; }
  const db = erp.makeDb(url, serviceKey);
  let run = null;
  try {
    const steps = await planSteps(db);
    run = await startRun(db, "daily", "sincronización diaria", steps);
    const ctx = await loadContext(db);
    const log = [];
    for (const step of steps) {
      if (Date.now() - started > BUDGET_MS) { log.push({ step: step.kind === "month" ? `${step.entityId} · ${step.periodId}` : step.kind, ok: true, skipped: true }); continue; }
      log.push(await runStep(db, ctx, step, "sincronización diaria"));
    }
    await appendRun(db, run.id, log, true);
    return { statusCode: 200 };
  } catch (e) {
    console.error(`[cashflow-erp-daily] ${e?.stack || e}`);
    if (run) await appendRun(db, run.id, [{ step: "sincronización", ok: false, error: e?.message || "Error inesperado" }], true).catch(() => null);
    return { statusCode: 500 };
  }
};
