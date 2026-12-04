// Длина тарифа в месяцах по 30 дней. Остаток короче 15 дней отбрасывается, 15 и больше дают ещё месяц.
// Вход: две даты. Выход: целое число месяцев. Проверка: tests/term.test.mjs.

const DAY_MS = 24 * 60 * 60 * 1000;
const MONTH_MS = 30 * DAY_MS;
const HALF_MS = 15 * DAY_MS;

export function billedMonths(start, end) {
  const from = new Date(start).getTime();
  const to = new Date(end).getTime();
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return 0;
  const span = to - from;
  const whole = Math.floor(span / MONTH_MS);
  const rest = span % MONTH_MS;
  return whole + (rest >= HALF_MS ? 1 : 0);
}

export function addDays(start, days) {
  return new Date(new Date(start).getTime() + Number(days) * DAY_MS).toISOString();
}

export { DAY_MS, MONTH_MS };
