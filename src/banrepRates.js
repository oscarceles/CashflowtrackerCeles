/**
 * COP/USD month rates from the official TRM (certified by the Superintendencia Financiera, published by the
 * Banco de la República), read from datos.gov.co, dataset 32sa-8pi3. The host must be in the CSP (netlify.toml).
 */
const TRM_URL = "https://www.datos.gov.co/resource/32sa-8pi3.json";
const DAY = 86400000;
const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
const dayMs = (iso) => Date.parse(`${iso.slice(0, 10)}T00:00:00Z`);

/** Each row covers vigenciadesde..vigenciahasta (weekends and holidays share one). Average of every calendar day; close = last day. */
export function trmMonthRates(rows, periodId) {
  const [y, m] = periodId.split("-").map(Number);
  const start = Date.UTC(y, m - 1, 1);
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const byDay = new Map();
  for (const r of rows) {
    const value = Number(r.valor), from = dayMs(r.vigenciadesde), to = dayMs(r.vigenciahasta);
    if (!(value > 0) || !Number.isFinite(from) || !Number.isFinite(to)) continue;
    for (let t = Math.max(from, start); t <= Math.min(to, start + (days - 1) * DAY); t += DAY) byDay.set(t, value);
  }
  const missing = [];
  for (let i = 0; i < days; i++) if (!byDay.has(start + i * DAY)) missing.push(new Date(start + i * DAY).toISOString().slice(0, 10));
  if (missing.length) {
    throw new Error(`La TRM de este mes aún no está completa: faltan ${missing.length} de ${days} días (desde ${missing[0]}). No se cambió ninguna tasa.`);
  }
  const sum = [...byDay.values()].reduce((a, b) => a + b, 0);
  return { avg: round2(sum / days), close: round2(byDay.get(start + (days - 1) * DAY)), days };
}

export async function fetchTrmMonth(periodId) {
  const [y, m] = periodId.split("-").map(Number);
  const last = String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, "0");
  const query = new URLSearchParams({
    $where: `vigenciahasta >= '${periodId}-01T00:00:00' AND vigenciadesde <= '${periodId}-${last}T00:00:00'`,
    $order: "vigenciadesde", $limit: "100",
  });
  let rows;
  try {
    const res = await fetch(`${TRM_URL}?${query}`, { signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(String(res.status));
    rows = await res.json();
  } catch {
    throw new Error("No se pudo consultar la TRM en datos.gov.co. Intenta de nuevo o ingresa las tasas a mano.");
  }
  return trmMonthRates(rows, periodId);
}
