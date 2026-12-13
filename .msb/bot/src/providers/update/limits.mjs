// Локальный конфиг тарифа установки: файл, проекты, боты, внешние копии.
// Проверка читает только этот файл и в Портал не ходит.
// Обновление — не чаще раза в час, из планового обращения за состоянием.
// Нет ответа, ошибка или пустое тело — файл не переписывается.
// Нет файла — вызывающий остаётся при своём прежнем правиле.
// Проверка: src/providers/tests/portal-limits.test.mjs.

import fsp from 'node:fs/promises';
import path from 'node:path';
import profile from '../../../shared/profile.cjs';
import { msbRoot } from '../paths.mjs';

const REFRESH_MS = 60 * 60 * 1000;

export function tariffPath(env = process.env) {
  return path.join(msbRoot(env.HOME, env), 'tariff.json');
}

export async function readTariffLimits(env = process.env) {
  try {
    const data = JSON.parse(await fsp.readFile(tariffPath(env), 'utf8'));
    return data?.limits && typeof data.limits === 'object' ? data.limits : null;
  } catch {
    return null;
  }
}

function portalAddress(env) {
  return {
    url: (profile.envValue(env, 'MSB_UPDATES_URL') || '').replace(/\/$/, ''),
    token: profile.envValue(env, 'MSB_UPDATES_TOKEN') || '',
  };
}

async function readRecord(env) {
  try {
    return JSON.parse(await fsp.readFile(tariffPath(env), 'utf8'));
  } catch {
    return null;
  }
}

export async function refreshTariff(env = process.env, fetchImpl = globalThis.fetch, now = new Date()) {
  const address = portalAddress(env);
  if (!address.url || !address.token) return { updated: false };
  const current = await readRecord(env);
  const at = Date.parse(current?.fetched_at || '');
  if (Number.isFinite(at) && now.getTime() - at < REFRESH_MS) return { updated: false };
  let res;
  try {
    res = await fetchImpl(`${address.url}/v1/service/delivery`, {
      headers: { authorization: `Bearer ${address.token}` },
    });
  } catch {
    return { updated: false };
  }
  if (!res?.ok) return { updated: false };
  const data = await res.json?.().catch(() => null);
  if (!data?.limits || typeof data.limits !== 'object') return { updated: false };
  const file = tariffPath(env);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, `${JSON.stringify({ limits: data.limits, fetched_at: now.toISOString() }, null, 2)}\n`, { mode: 0o600 });
  await fsp.rename(tmp, file);
  return { updated: true };
}

export function bytesFromMb(mb) {
  const n = Number(mb);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * 1024 * 1024);
}

export async function assertExternalBackup(env = process.env) {
  const limits = await readTariffLimits(env);
  if (limits && !limits.backups) {
    throw new Error('На этом тарифе внешних копий нет.');
  }
}
