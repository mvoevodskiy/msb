// Предупреждения за 5, 3 и 1 день и отметка продления за 24 часа.
// Повторный проход то же событие не пишет. Оплату само не включает.
// Проверка: tests/jobs.test.mjs.

import path from 'node:path';
import { nowIso, readJson, writeJsonAtomic } from '../util.mjs';
import { daysLeft, renewalDue, warningDue } from './decide.mjs';

export function noticesPath(dataDir) {
  return path.join(dataDir, 'jobs', 'notices.json');
}

export async function readNotices(dataDir) {
  const data = await readJson(noticesPath(dataDir), []);
  return Array.isArray(data) ? data : [];
}

export async function collectDue(jobs, dataDir, now = new Date(), clients = null) {
  const numbers = await jobs.readNumbers();
  const existing = await readNotices(dataDir);
  const seen = new Set(existing.map(noticeKey));
  const legacyWarnings = existing.filter(item => item.kind === 'warn' && !item.period_end && Number.isFinite(Date.parse(item.at)));
  const fresh = [];
  for (const row of await jobs.listSubscriptions()) {
    // Архивной установке предупреждения и отметки срока не нужны.
    if (clients && (await clients.getInstallation(row.installation_id))?.archived_at) continue;
    if (warningDue(row.period_end, now, numbers)) {
      const mark = String(daysLeft(row.period_end, now));
      // В прежней записи были время предупреждения и остаток дней, но не дата конца периода.
      const alreadyWarned = legacyWarnings.some(item => item.installation_id === row.installation_id
        && item.mark === mark && daysLeft(row.period_end, item.at) === Number(mark));
      if (!alreadyWarned) push(fresh, seen, row.installation_id, 'warn', mark, now, row.period_end);
    }
    if (renewalDue(row.period_end, now, numbers)) {
      push(fresh, seen, row.installation_id, 'renew', row.period_end, now);
    }
    if (new Date(row.period_end).getTime() <= (now instanceof Date ? now.getTime() : new Date(now).getTime())) {
      push(fresh, seen, row.installation_id, 'kz', row.period_end, now);
    }
  }
  if (fresh.length) await writeJsonAtomic(noticesPath(dataDir), existing.concat(fresh));
  return fresh;
}

function noticeKey(item) {
  return `${item.installation_id}:${item.kind}:${item.mark}:${item.period_end || ''}`;
}

function push(fresh, seen, installationId, kind, mark, now, periodEnd) {
  const item = { installation_id: installationId, kind, mark, at: now instanceof Date ? now.toISOString() : nowIso() };
  if (periodEnd) item.period_end = periodEnd;
  const key = noticeKey(item);
  if (seen.has(key)) return;
  seen.add(key);
  fresh.push(item);
}
