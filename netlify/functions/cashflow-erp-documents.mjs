// Cashflow → Contabilidad (ERP) → «Documentos contables de Xeles»: upload (or delete) a CONTPAQi balanza, auxiliar,
// estado de posición financiera, libro diario or pólizas for a month. Needs edit access to Cashflow. Bundled with
// esbuild (netlify.toml) because it imports the importer from src/.

import erp from "../lib/erp.cjs";
import { loadContext } from "../lib/cashflowSync.mjs";
import { deleteDocument, uploadDocument } from "../lib/cashflowDocs.mjs";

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
    if (moduleAccess(auth.member, "cashflow") !== "edit") return jsonResponse(403, { error: "Se necesita acceso de edición a Cashflow para subir documentos contables." });
    body = readBody(event);
    const ctx = await loadContext(db);
    if (body.action === "upload") return jsonResponse(200, await uploadDocument(db, ctx, body, auth.email));
    if (body.action === "delete") return jsonResponse(200, await deleteDocument(db, ctx, body, auth.email));
    return jsonResponse(400, { error: "Unknown action" });
  } catch (e) {
    console.error(`[cashflow-erp-documents] ${body?.action || ""} ${body?.kind || ""} ${body?.periodId || ""}: ${e instanceof ErpError ? `${e.status} ${e.message}` : e?.stack || e}`);
    if (e instanceof ErpError) return jsonResponse(e.status, { error: e.message });
    return jsonResponse(502, { error: "No se pudo procesar el documento." });
  }
};
