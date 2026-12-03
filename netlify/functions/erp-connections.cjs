// Read-only connections from Board → Financials to the entities' ERPs. The ERP credentials live only in the
// Netlify environment and the QuickBooks OAuth tokens in public.erp_tokens (service role only); the browser
// receives connection status and report contents, never keys or tokens. The ERP clients are shared with the
// Cashflow sync in netlify/lib/erp.cjs.

const crypto = require("crypto");
const {
  connections, qboConfig, qboConfigured, siigoConfigured, moduleAccess, jsonResponse, readBody, ErpError, supabaseEnv,
  makeDb, authenticate, siigoAuth, siigoTrialBalance, basicAuth, qboTokenRequest, tokenRow, qboGet, qboMonth,
} = require("../lib/erp.cjs");

const qboAuthorizeUrl = "https://appcenter.intuit.com/connect/oauth2";
const qboRevokeUrl = "https://developer.api.intuit.com/v2/oauth2/tokens/revoke";
const qboScope = "com.intuit.quickbooks.accounting";

// The redirect URI is this function on the domain the user is on; each one must be registered in the Intuit app.
const appOrigins = ["https://cashflow.celes.ai", "https://workspace.celes.ai", "http://localhost:8888"];
const requestOrigin = (event) => {
  const host = event.headers["x-forwarded-host"] || event.headers.host || "";
  const origin = `${host.startsWith("localhost") ? "http" : "https"}://${host}`;
  return appOrigins.includes(origin) ? origin : appOrigins[0];
};
const redirectUriFor = (origin) => `${origin}/.netlify/functions/erp-connections`;
const stateCookie = "erp_qbo_state";

// The OAuth state carries the entity, the user and an expiry, signed with the client secret; its nonce must
// also match an HttpOnly cookie set in the same browser, so a callback cannot be replayed from elsewhere.
const sign = (payload) => crypto.createHmac("sha256", qboConfig().clientSecret).update(payload).digest("base64url");
const makeState = (data) => { const payload = Buffer.from(JSON.stringify(data)).toString("base64url"); return `${payload}.${sign(payload)}`; };
const readState = (state) => {
  const [payload, signature] = String(state || "").split(".");
  if (!payload || !signature) return null;
  const expected = sign(payload);
  if (expected.length !== signature.length || !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature))) return null;
  try { const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")); return data.exp > Date.now() ? data : null; } catch { return null; }
};
const readCookie = (event, name) => {
  const raw = event.headers.cookie || event.headers.Cookie || "";
  const found = raw.split(/;\s*/).find((c) => c.startsWith(`${name}=`));
  return found ? decodeURIComponent(found.slice(name.length + 1)) : null;
};

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const clearStateCookie = `${stateCookie}=; Path=/.netlify/functions/erp-connections; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
const htmlPage = (statusCode, title, message, origin) => ({
  statusCode,
  headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Set-Cookie": clearStateCookie },
  body: `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><title>${title}</title></head><body style="font-family:system-ui,sans-serif;max-width:560px;margin:80px auto;padding:0 20px;color:#0f172a">`
    + `<h1 style="font-size:20px">${title}</h1><p>${message}</p><p><a href="${origin}/">Volver a Celes</a> y abrir Board → Financials → Conexiones ERP (prueba).</p></body></html>`,
});

/** Intuit redirects the browser here (GET) after the user authorizes or cancels the connection. */
const qboCallback = async (event, db) => {
  const origin = requestOrigin(event);
  const q = event.queryStringParameters || {};
  const state = readState(q.state);
  if (!state || readCookie(event, stateCookie) !== state.nonce) return htmlPage(400, "No se pudo conectar QuickBooks", "La solicitud venció o no se inició desde este navegador. Vuelve a intentarlo desde la app.", origin);
  if (q.error) return htmlPage(400, "Conexión cancelada", `QuickBooks no autorizó la conexión (${escapeHtml(q.error)}).`, origin);
  if (!q.code || !q.realmId) return htmlPage(400, "No se pudo conectar QuickBooks", "Intuit no devolvió el código de autorización.", origin);
  if (moduleAccess(await db.member(state.email), "board") !== "edit") return htmlPage(403, "Sin permiso", "Tu cuenta ya no tiene acceso de edición a Board.", origin);
  try {
    const data = await qboTokenRequest({ grant_type: "authorization_code", code: q.code, redirect_uri: redirectUriFor(origin) });
    await db.saveToken(tokenRow(state.entityId, data, {
      environment: qboConfig().environment, realm_id: String(q.realmId), connected_by: state.email, connected_at: new Date().toISOString(),
    }));
  } catch (e) {
    console.error(`[erp-connections] qbo callback ${state.entityId}: ${e instanceof ErpError ? e.message : e?.stack || e}`);
    return htmlPage(502, "No se pudo conectar QuickBooks", escapeHtml(e instanceof ErpError ? e.message : "Error al guardar la conexión."), origin);
  }
  return htmlPage(200, "QuickBooks conectado", `La empresa ${escapeHtml(q.realmId)} quedó conectada (${qboConfig().environment}).`, origin);
};

exports.handler = async (event) => {
  const { url: supabaseUrl, anonKey, serviceKey } = supabaseEnv();
  if (!supabaseUrl || !anonKey || !serviceKey) return jsonResponse(503, { error: "ERP service is not configured" });
  const db = makeDb(supabaseUrl, serviceKey);

  if (event.httpMethod === "GET") {
    if ((event.queryStringParameters || {}).state && qboConfigured()) {
      try { return await qboCallback(event, db); } catch (e) {
        console.error(`[erp-connections] qbo callback: ${e?.stack || e}`);
        return htmlPage(502, "No se pudo conectar QuickBooks", "El servicio no está disponible.", requestOrigin(event));
      }
    }
    return jsonResponse(405, { error: "Method not allowed" });
  }
  if (event.httpMethod !== "POST") return jsonResponse(405, { error: "Method not allowed" });

  let body = {};
  try {
    const auth = await authenticate(event, db, anonKey, supabaseUrl);
    if (auth.error) return auth.error;
    const { email, member } = auth;
    // Pulling the books straight from an ERP is part of preparing the consolidation: Board edit access only.
    if (moduleAccess(member, "board") !== "edit") return jsonResponse(403, { error: "Se necesita acceso de edición a Board para usar las conexiones ERP." });

    body = readBody(event);
    const action = body.action;

    if (action === "status") {
      const list = [];
      for (const [entityId, c] of Object.entries(connections)) {
        if (c.provider === "siigo") list.push({ entityId, provider: c.provider, label: c.label, configured: siigoConfigured() });
        if (c.provider === "qbo") {
          let saved = null, tableMissing = false;
          try { saved = await db.token(entityId); } catch { tableMissing = true; }
          list.push({
            entityId, provider: c.provider, label: c.label, configured: qboConfigured(), environment: qboConfig().environment, oauth: true, tableMissing,
            connected: saved ? { environment: saved.environment, realmId: saved.realm_id, by: saved.connected_by, at: saved.connected_at, refreshExpiresAt: saved.refresh_expires_at } : null,
          });
        }
      }
      return jsonResponse(200, { connections: list });
    }

    const connection = connections[body.entityId];
    if (!connection) return jsonResponse(404, { error: "Esta entidad no tiene conexión ERP." });
    const isMonth = typeof body.periodId === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(body.periodId);

    if (connection.provider === "qbo") {
      if (action === "connect") {
        if (!qboConfigured()) return jsonResponse(503, { error: "Faltan las llaves de QuickBooks en el servidor (QBO_CLIENT_ID, QBO_CLIENT_SECRET)." });
        const nonce = crypto.randomBytes(24).toString("base64url");
        const state = makeState({ nonce, entityId: body.entityId, email, exp: Date.now() + 10 * 60_000 });
        const url = new URL(qboAuthorizeUrl);
        url.search = new URLSearchParams({ client_id: qboConfig().clientId, response_type: "code", scope: qboScope, redirect_uri: redirectUriFor(requestOrigin(event)), state }).toString();
        const response = jsonResponse(200, { url: url.toString() });
        response.headers["Set-Cookie"] = `${stateCookie}=${encodeURIComponent(nonce)}; Path=/.netlify/functions/erp-connections; HttpOnly; Secure; SameSite=Lax; Max-Age=600`;
        return response;
      }
      if (action === "disconnect") {
        const saved = await db.token(body.entityId);
        if (saved) {
          await fetch(qboRevokeUrl, { method: "POST", headers: { Authorization: basicAuth(), Accept: "application/json", "Content-Type": "application/json" }, body: JSON.stringify({ token: saved.refresh_token }) }).catch(() => null);
          await db.deleteToken(body.entityId);
        }
        return jsonResponse(200, { disconnected: true });
      }
      if (action === "test") {
        const started = Date.now();
        const { data, session } = await qboGet(db, body.entityId, "companyinfo/{realm}");
        return jsonResponse(200, { ok: true, provider: connection.label, company: data.CompanyInfo?.CompanyName || null, environment: session.environment, ms: Date.now() - started, testedAt: new Date().toISOString() });
      }
      if (action === "fetch-month") {
        if (!isMonth) return jsonResponse(400, { error: "Mes inválido" });
        const month = await qboMonth(db, body.entityId, body.periodId);
        return jsonResponse(200, { ...month, provider: connection.label, periodId: body.periodId, fetchedAt: new Date().toISOString(), fetchedBy: email });
      }
      return jsonResponse(400, { error: "Unknown ERP action" });
    }

    if (action === "test") {
      const started = Date.now();
      await siigoAuth(true);
      return jsonResponse(200, { ok: true, provider: connection.label, ms: Date.now() - started, testedAt: new Date().toISOString() });
    }

    if (action === "fetch-month") {
      if (!isMonth) return jsonResponse(400, { error: "Mes inválido" });
      const file = await siigoTrialBalance(body.periodId);
      return jsonResponse(200, { files: [file], provider: connection.label, periodId: body.periodId, fetchedAt: new Date().toISOString(), fetchedBy: email });
    }

    return jsonResponse(400, { error: "Unknown ERP action" });
  } catch (e) {
    // Errors go to the Netlify function log (messages carry Intuit's intuit_tid, never tokens or credentials).
    console.error(`[erp-connections] ${body?.action || event.httpMethod} ${body?.entityId || ""}: ${e instanceof ErpError ? `${e.status} ${e.message}` : e?.stack || e}`);
    if (e instanceof ErpError) return jsonResponse(e.status, { error: e.message });
    return jsonResponse(502, { error: "El servicio de conexiones ERP no está disponible." });
  }
};
