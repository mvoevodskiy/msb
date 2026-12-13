// Срок внешней копии и лишние архивы читаются из локального конфига тарифа.
// Раз в час тот же тик спрашивает Портал и переписывает конфиг только при ответе.
// Локальные 14 копий этот модуль не трогает. Чужой файл в облаке не удаляется:
// в список попадают только архивы MSB-backups/<набор>/<метка>.tar.gz.
// Запуск: [main](../main.mjs). Проверка: tests/backup-schedule.test.mjs.

import { deleteGdriveCopy, listGdriveCopies } from './destinations/gdrive.mjs';
import { deleteYandexCopy, listYandexCopies } from './destinations/yandex.mjs';
import { KIND_IDS } from './kinds.mjs';
import { readTariffLimits, refreshTariff } from '../providers/update/limits.mjs';
import { readConfig } from './store.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;

export function parseStamp(stamp) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(String(stamp || ''));
  if (!match) return null;
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6]));
}

export function backupDue(lastStamp, everyDays, now) {
  const days = Number(everyDays);
  if (!Number.isInteger(days) || days < 1) return false;
  if (!lastStamp) return true;
  const at = parseStamp(lastStamp);
  if (at == null) return false;
  return now.getTime() - at >= days * DAY_MS;
}

export function stampsToDrop(stamps, retention) {
  if (!retention) return [];
  const max = Number(retention.max);
  const min = Number(retention.min);
  if (!Number.isInteger(max) || max < 1 || !Number.isInteger(min) || min < 1) return [];
  const unique = [...new Set(stamps.filter(Boolean))].sort();
  const overflow = unique.length - max;
  if (overflow <= 0) return [];
  const drop = Math.min(overflow, Math.max(0, unique.length - min));
  return unique.slice(0, drop);
}

async function listed(storage, kind, cfg, fetchImpl) {
  if (storage === 'yandex') {
    if (!cfg.yandex?.token) return [];
    return listYandexCopies({ token: cfg.yandex.token, kind, fetch: fetchImpl });
  }
  if (storage === 'gdrive') {
    if (!cfg.gdrive?.clientId || !cfg.gdrive?.clientSecret || !cfg.gdrive?.refreshToken) return [];
    return listGdriveCopies({ creds: cfg.gdrive, kind, fetch: fetchImpl });
  }
  return [];
}

export async function pruneRemoteCopies({ storage, kind, cfg, fetch: fetchImpl, limits }) {
  if (storage !== 'yandex' && storage !== 'gdrive') return [];
  const drop = stampsToDrop((await listed(storage, kind, cfg, fetchImpl)).map((item) => item.stamp), limits?.backups);
  for (const stamp of drop) {
    if (storage === 'yandex') await deleteYandexCopy({ token: cfg.yandex.token, kind, stamp, fetch: fetchImpl });
    else await deleteGdriveCopy({ creds: cfg.gdrive, kind, stamp, fetch: fetchImpl });
  }
  return drop;
}

export async function runDueBackups({ env = process.env, fetch: fetchImpl = globalThis.fetch, now = new Date(), run } = {}) {
  const limits = await readTariffLimits(env);
  const every = limits?.backups?.every_days;
  if (!every || !run) return { ran: [] };
  const cfg = await readConfig(env);
  if (cfg.destination !== 'yandex' && cfg.destination !== 'gdrive') return { ran: [] };
  const ran = [];
  for (const kind of KIND_IDS) {
    const copies = await listed(cfg.destination, kind, cfg, fetchImpl);
    const latest = copies.map((item) => item.stamp).sort().at(-1) || null;
    if (!backupDue(latest, every, now)) continue;
    await run({ kind, env, fetch: fetchImpl, now });
    ran.push(kind);
  }
  return { ran };
}

export function startBackupScheduler({ run, env = process.env, fetchImpl = globalThis.fetch, log = console.error } = {}) {
  let stopped = false;
  let busy = false;
  const boot = setTimeout(tick, 45_000);
  const timer = setInterval(tick, 60 * 60 * 1000);
  boot.unref?.();
  timer.unref?.();

  async function tick() {
    if (stopped || busy) return;
    busy = true;
    try {
      await refreshTariff(env, fetchImpl);
      await runDueBackups({ env, fetch: fetchImpl, run });
    } catch (err) {
      log(`[msb/backup] tick error: ${err.message}`);
    } finally {
      busy = false;
    }
  }

  return {
    stop() {
      stopped = true;
      clearTimeout(boot);
      clearInterval(timer);
    },
  };
}
