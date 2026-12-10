// "Dólar observado" (CLP per USD) of a month, read from the Banco Central de Chile's public SIETE page. The page
// has no cross-origin access (and the BCCh API needs a registered user), so Board → Financials > Tasas asks this function.

const seriesUrl = "https://si3.bcentral.cl/Indicadoressiete/secure/Serie.aspx?gcode=PRE_TCO&param=RABmAFYAWQB3AGYAaQBuAEkALQAzADUAbgBNAGgAaAAkADUAVwBQAC4AbQBYADAARwBOAGUAYwBjACMAQQBaAHAARgBhAGcAUABTAGUAdwA1ADQAMQA0AE0AawBLAF8AdQBDACQASABzAG0AXwA2AHQAawBvAFcAZwBKAEwAegBzAF8AbgBMAHIAYgBDAC4ARQA3AFUAVwB4AFIAWQBhAEEAOABkAHkAZwAxAEEARAA=";
const MONTHS = ["Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio", "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"];

const jsonResponse = (statusCode, body) => ({
  statusCode,
  headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" },
  body: JSON.stringify(body),
});

// Mirrors public.module_access() in supabase/security-hardening.sql and src/access.js, for Board edit access.
const canEditBoard = (member) => Boolean(member) && (member.role === "super_admin"
  || (["admin", "colaborador"].includes(member.role) && member.modules?.board === "edit"));

const hidden = (html, name) => {
  const m = html.match(new RegExp(`name="${name}"[^>]*value="([^"]*)"`)) || html.match(new RegExp(`value="([^"]*)"[^>]*name="${name}"`));
  return m ? m[1].replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">") : null;
};

/**
 * The page shows one year: a row per day of the month (cells gr_ctlNN_<Mes>, NN = day + 1) and a column per month.
 * Empty cell = no observed dollar that day (weekend or holiday). Values use Chilean format ("1.017,66").
 */
const parseDolarPage = (html, period) => {
  if (!/D&#243;lar observado|Dólar observado/.test(html)) throw new Error("unexpected BCCh page (series name not found)");
  const year = (html.match(/id="lblAnioValor"[^>]*>\s*(\d{4})/) || [])[1];
  const [y, m] = period.split("-");
  if (year !== y) throw new Error(`BCCh page shows year ${year}, not ${y}`);
  const month = MONTHS[Number(m) - 1];
  const rows = [];
  for (const match of html.matchAll(new RegExp(`id="gr_ctl(\\d+)_${month}"[^>]*>\\s*([^<]*?)\\s*<`, "g"))) {
    const day = Number(match[1]) - 1;
    const raw = match[2].replace(/\./g, "").replace(",", ".");
    if (day < 1 || day > 31) continue;
    rows.push({ date: `${period}-${String(day).padStart(2, "0")}`, value: raw && Number(raw) > 0 ? Number(raw) : null });
  }
  if (!rows.length) throw new Error("unexpected BCCh page layout (no day cells)");
  return rows;
};

exports.parseDolarPage = parseDolarPage;

/** Page of the period's year: the page opens on the current year; another year needs the page's own postback. */
async function fetchYearPage(year) {
  const first = await fetch(seriesUrl, { signal: AbortSignal.timeout(8000) });
  if (!first.ok) throw new Error(`BCCh HTTP ${first.status}`);
  const html = await first.text();
  if ((html.match(/id="lblAnioValor"[^>]*>\s*(\d{4})/) || [])[1] === String(year)) return html;
  const cookie = (first.headers.getSetCookie?.() || []).map((c) => c.split(";")[0]).join("; ");
  const body = new URLSearchParams({
    __EVENTTARGET: "DrDwnFechas", __EVENTARGUMENT: "", __LASTFOCUS: "",
    __VIEWSTATE: hidden(html, "__VIEWSTATE") || "", __VIEWSTATEGENERATOR: hidden(html, "__VIEWSTATEGENERATOR") || "",
    __EVENTVALIDATION: hidden(html, "__EVENTVALIDATION") || "", DrDwnFechas: String(year),
  });
  const second = await fetch(seriesUrl, {
    method: "POST", body, signal: AbortSignal.timeout(8000),
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...(cookie ? { Cookie: cookie } : {}) },
  });
  if (!second.ok) throw new Error(`BCCh HTTP ${second.status} (year ${year})`);
  return second.text();
}

exports.fetchYearPage = fetchYearPage;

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

    const html = await fetchYearPage(Number(period.slice(0, 4)));
    return jsonResponse(200, { rows: parseDolarPage(html, period) });
  } catch (e) {
    console.error(`[bcch-dolar] ${period}: ${e?.stack || e}`);
    return jsonResponse(502, { error: "No se pudo consultar el dólar observado en el Banco Central de Chile. Intenta de nuevo o ingresa las tasas a mano." });
  }
};
