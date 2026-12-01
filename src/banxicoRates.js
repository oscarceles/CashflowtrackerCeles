/**
 * MXN/USD month rates from Banxico's FIX ("Determinación" date), through netlify/functions/banxico-fix.cjs.
 */
import { supabase } from "./supabaseClient";
import { fixMonthRates } from "./fixMonth";

const todayInMexico = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

export async function fetchFixMonth(periodId) {
  const { data } = await supabase.auth.getSession();
  const token = data?.session?.access_token;
  if (!token) throw new Error("La sesión expiró: vuelve a iniciar sesión.");
  let response, body;
  try {
    response = await fetch(`/.netlify/functions/banxico-fix?period=${periodId}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20000) });
    body = await response.json();
  } catch {
    throw new Error("No se pudo consultar el FIX en Banxico. Intenta de nuevo o ingresa las tasas a mano.");
  }
  if (!response.ok) throw new Error(body.error || `Error ${response.status}`);
  return fixMonthRates(body.rows, periodId, todayInMexico());
}
