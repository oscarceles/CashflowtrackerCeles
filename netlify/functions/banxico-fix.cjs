// FIX exchange rate (MXN per USD) of a month, read from Banxico's public historical page. Banxico allows no
// cross-origin calls to that page (and its API needs a token), so Board → Financials > Tasas asks this function.

const banxicoUrl = "https://www.banxico.org.mx/tipcamb/tipCamIHAction.do";

const jsonResponse = (statusCode, body) => ({
  statusCode,
  headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" },
  body: JSON.stringify(body),
});

// Mirrors public.module_access() in supabase/security-hardening.sql and src/access.js, for Board edit access.
const canEditBoard = (member) => Boolean(member) && (member.role === "super_admin"
  || (["admin", "colaborador"].includes(member.role) && member.modules?.board === "edit"));

/**
 * The page lays out one column per table: N dates (newest first), then N values of "Determinación" (the FIX),
 * N of "Publicación DOF" and N of "Para solventar obligaciones". "N/E" = no FIX that day (weekend or holiday).
 */
const parseFixPage = (html) => {
  const header = html.indexOf("Determinaci"), dof = html.indexOf("Publicaci", header);
  const cells = [...html.matchAll(/<td[^>]*class="renglon(?:Par|Non)"[^>]*>\s*([^<]*?)\s*<\/td>/g)].map((m) => m[1]).filter(Boolean);
  const dates = cells.filter((c) => /^\d{2}\/\d{2}\/\d{4}$/.test(c));
  if (!dates.length) return [];
  const values = cells.slice(dates.length).filter((c) => /^(\d+\.\d+|N\/E)$/.test(c));
  if (header < 0 || dof < 0 || cells.slice(0, dates.length).join() !== dates.join() || values.length !== dates.length * 3) throw new Error("unexpected Banxico page layout");
  return dates.map((d, i) => ({ date: d.split("/").reverse().join("-"), fix: values[i] === "N/E" ? null : Number(values[i]) }));
};

exports.parseFixPage = parseFixPage;

exports.handler = async (event) => {
  if (event.httpMethod !== "GET") return jsonResponse(405, { error: "Method not allowed" });
  const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const anonKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !anonKey || !serviceKey) return jsonResponse(503, { error: "Rates service is not configured" });

  const authorization = event.headers.authorization || event.headers.Authorization || "";
  if (!authorization.toLowerCase().startsWith("bearer ")) return jsonResponse(401, { error: "Sign-in required" });
  const period = (event.queryStringParameters || {}).period || "";
  if (!/^20\d{2}-(0[1-9]|1[0-2])$/.test(period)) return jsonResponse(400, { error: "Invalid period" });

  try {
    const userResponse = await fetch(`${supabaseUrl}/auth/v1/user`, { headers: { apikey: anonKey, Authorization: authorization } });
    if (!userResponse.ok) return jsonResponse(401, { error: "Session is invalid or expired" });
    const user = await userResponse.json();
    const email = user.email?.toLowerCase();
    if (!email || !user.email_confirmed_at) return jsonResponse(403, { error: "Account is not authorized" });
    const memberUrl = new URL(`${supabaseUrl}/rest/v1/allowed_users`);
    memberUrl.search = new URLSearchParams({ select: "role,modules", email: `eq.${email}`, limit: "1" }).toString();
    const memberResponse = await fetch(memberUrl, { headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` } });
    if (!memberResponse.ok) return jsonResponse(503, { error: "Could not verify access" });
    if (!canEditBoard((await memberResponse.json())[0])) return jsonResponse(403, { error: "Se necesita acceso de edición a Board." });

    const [y, m] = period.split("-").map(Number);
    const last = String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, "0");
    const response = await fetch(banxicoUrl, {
      method: "POST",
      body: new URLSearchParams({ idioma: "sp", fechaInicial: `01/${period.slice(5)}/${y}`, fechaFinal: `${last}/${period.slice(5)}/${y}`, salida: "HTML" }),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error(`Banxico HTTP ${response.status}`);
    return jsonResponse(200, { rows: parseFixPage(await response.text()) });
  } catch (e) {
    console.error(`[banxico-fix] ${period}: ${e?.stack || e}`);
    return jsonResponse(502, { error: "No se pudo consultar el FIX en Banxico. Intenta de nuevo o ingresa las tasas a mano." });
  }
};
