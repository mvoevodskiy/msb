// Решения по подписке. Числа приходят снаружи и читаются в момент вызова.
// Вход: тариф, даты, запись чисел. Выход: сумма, срок или отказ в байтах архива.
// Банка и SSH здесь нет. Проверка: tests/jobs.test.mjs.

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

function at(value) {
  const date = value instanceof Date ? value : new Date(value);
  const time = date.getTime();
  if (Number.isNaN(time)) throw Object.assign(new Error('bad date'), { code: 'bad_date' });
  return time;
}

export function renewalDue(periodEnd, now, numbers) {
  const end = at(periodEnd);
  const current = at(now);
  const openAt = end - Number(numbers.renew_before_hours) * HOUR_MS;
  return current >= openAt && current < end;
}

export function daysLeft(periodEnd, now) {
  return Math.ceil((at(periodEnd) - at(now)) / DAY_MS);
}

export function warningDue(periodEnd, now, numbers) {
  const days = Array.isArray(numbers.warn_days) ? numbers.warn_days : [];
  return days.includes(daysLeft(periodEnd, now));
}

export function upgradeCharge(fromPrice, toPrice, daysLeft, numbers) {
  const from = Number(fromPrice);
  const to = Number(toPrice);
  const left = Number(daysLeft);
  const threshold = Number(numbers.upgrade_full_difference_if_more_than_days);
  if (left > threshold) return to - from;
  return to;
}

export function downgradeAt(periodEnd) {
  return new Date(at(periodEnd)).toISOString();
}

export function errorSupportOpen(periodEnd, now, numbers) {
  const days = Number(numbers.error_support_days_after_end);
  if (!Number.isFinite(days) || days < 0) return false;
  return at(now) < at(periodEnd) + days * DAY_MS && at(now) >= at(periodEnd);
}

export function resumeCharge(priceMonth, versionChanged) {
  const price = Number(priceMonth);
  return versionChanged ? price * 2 : price;
}

export function mayDeleteCorrespondence(createdAt, now, numbers, projectRunning) {
  const ageMs = at(now) - at(createdAt);
  const minMs = Number(numbers.correspondence_min_keep_days) * DAY_MS;
  if (ageMs < minMs) return false;
  return projectRunning !== true;
}

export function deliveryDecision({ now, periodEnd, paths }) {
  const active = at(now) < at(periodEnd);
  return {
    heartbeat: true,
    updates: active,
    paths: active ? paths : [],
  };
}
