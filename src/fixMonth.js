const round4 = (n) => Math.round((n + Number.EPSILON) * 10000) / 10000;

/**
 * Average of the FIX of the month's business days; close = FIX of the last business day. Banxico lists every calendar
 * day (fix null on weekends and holidays), so a month is complete when it is over and no day is missing.
 */
export function fixMonthRates(rows, periodId, today) {
  const [y, m] = periodId.split("-").map(Number);
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const month = (rows || []).filter((r) => r.date.startsWith(periodId)).sort((a, b) => a.date.localeCompare(b.date));
  const listed = new Set(month.map((r) => r.date)).size;
  const values = month.map((r) => r.fix).filter((v) => v > 0);
  if (today <= `${periodId}-${days}` || listed !== days || !values.length) {
    throw new Error(`El FIX de este mes aún no está completo: Banxico publica ${listed} de ${days} días${today <= `${periodId}-${days}` ? " y el mes no ha terminado" : ""}. No se cambió ninguna tasa.`);
  }
  return { avg: round4(values.reduce((a, b) => a + b, 0) / values.length), close: round4(values[values.length - 1]), days: values.length };
}
