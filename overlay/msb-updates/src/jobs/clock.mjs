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

export async function collectDue(jobs, dataDir, now = new Date()) {
  const numbers = await jobs.readNumbers();
  const existing = await readNotices(dataDir);
  const seen = new Set(existing.map((item) => `${item.installation_id}:${item.kind}:${item.mark}`));
  const fresh = [];
  for (const row of await jobs.listSubscriptions()) {
    if (warningDue(row.period_end, now, numbers)) {
      const mark = String(daysLeft(row.period_end, now));
      push(fresh, seen, row.installation_id, 'warn', mark, now);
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

function push(fresh, seen, installationId, kind, mark, now) {
  const key = `${installationId}:${kind}:${mark}`;
  if (seen.has(key)) return;
  seen.add(key);
  fresh.push({ installation_id: installationId, kind, mark, at: now instanceof Date ? now.toISOString() : nowIso() });
}
