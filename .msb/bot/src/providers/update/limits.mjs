// Лимиты тарифа в момент проверки. В поставке бота чисел нет.
// Нет адреса портала — вызывающий остаётся при своём прежнем правиле.
// Проверка: tests/portal-limits.test.mjs.

import profile from '../../../shared/profile.cjs';

export async function readPortalLimits(env = process.env, fetchImpl = globalThis.fetch) {
  const url = (profile.envValue(env, 'MSB_UPDATES_URL') || '').replace(/\/$/, '');
  const token = profile.envValue(env, 'MSB_UPDATES_TOKEN') || '';
  if (!url || !token) return null;
  let res;
  try {
    res = await fetchImpl(`${url}/v1/service/delivery`, {
      headers: { authorization: `Bearer ${token}` },
    });
  } catch {
    throw Object.assign(new Error('Лимиты портала сейчас недоступны.'), { code: 'limits_unreachable' });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error('Лимиты портала сейчас недоступны.'), { code: 'limits_unreachable' });
  return data.limits ?? null;
}

export function bytesFromMb(mb) {
  const n = Number(mb);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * 1024 * 1024);
}

export async function assertExternalBackup(env = process.env, fetchImpl = globalThis.fetch) {
  const limits = await readPortalLimits(env, fetchImpl);
  if (limits && !limits.backups) {
    throw new Error('На этом тарифе внешних копий нет.');
  }
}
