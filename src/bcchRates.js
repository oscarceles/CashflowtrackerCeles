/**
 * CLP/USD month rates from the Banco Central de Chile's "dólar observado", through netlify/functions/bcch-dolar.cjs.
 */
import { supabase } from "./supabaseClient";

const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
const todayInChile = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Santiago", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

/**
 * Average of the dólar observado published on the month's business days; close = the last one published in the month
 * (the rate in force on its last day). The month must be over.
 */
export function dolarMonthRates(rows, periodId, today) {
  const [y, m] = periodId.split("-").map(Number);
  const last = `${periodId}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, "0")}`;
  const values = (rows || []).filter((r) => r.date.startsWith(periodId) && r.date <= last && r.value > 0).sort((a, b) => a.date.localeCompare(b.date));
  if (today <= last) throw new Error("El mes no ha terminado: el dólar observado del Banco Central de Chile aún no está completo. No se cambió ninguna tasa.");
  if (values.length < 15) throw new Error(`El Banco Central de Chile publica solo ${values.length} días de dólar observado para este mes. No se cambió ninguna tasa.`);
  return { avg: round2(values.reduce((s, r) => s + r.value, 0) / values.length), close: round2(values[values.length - 1].value), days: values.length };
}

export async function fetchDolarMonth(periodId) {
  const { data } = await supabase.auth.getSession();
  const token = data?.session?.access_token;
  if (!token) throw new Error("La sesión expiró: vuelve a iniciar sesión.");
  let response, body;
  try {
    response = await fetch(`/.netlify/functions/bcch-dolar?period=${periodId}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(25000) });
    body = await response.json();
  } catch {
    throw new Error("No se pudo consultar el dólar observado en el Banco Central de Chile. Intenta de nuevo o ingresa las tasas a mano.");
  }
  if (!response.ok) throw new Error(body.error || `Error ${response.status}`);
  return dolarMonthRates(body.rows, periodId, todayInChile());
}
