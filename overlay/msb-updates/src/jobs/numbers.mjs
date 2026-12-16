// Числа Портала. Файл читается при каждом решении, кэш процесса не держит.
// Вход: каталог данных. Выход: запись чисел и тарифов Aide.
// Проверка: tests/jobs.test.mjs.

import path from 'node:path';
import { readJson, writeJsonAtomic } from '../util.mjs';

export const DEFAULT_NUMBERS = Object.freeze({
  renew_before_hours: 24,
  warn_days: Object.freeze([5, 3, 1]),
  upgrade_full_difference_if_more_than_days: 5,
  error_support_days_after_end: 10,
  correspondence_min_keep_days: 30,
  project_running: true,
  vm: Object.freeze({ memory_mb: 4096, disk_gb: 80, hetzner_type: 'cpx22', digitalocean_size: 's-2vcpu-4gb' }),
  tariffs: Object.freeze({
    start: Object.freeze({
      price_month: 2500, bots_max: 3, projects_max: 5, file_max_mb: 20, extensions: false, providers: 'basic',
      backups: null,
    }),
    // «Только бот»: полный функционал без ограничений, сервер и подписка со стороны клиента.
    full: Object.freeze({
      price_month: 15000, bots_max: null, projects_max: null, file_max_mb: 500, extensions: true, providers: 'full',
      backups: Object.freeze({ every_days: 5, keep: 3 }),
    }),
    // «Максимальный»: полностью всё наше, включая сервер и подписку.
    max: Object.freeze({
      price_month: 49000, bots_max: null, projects_max: null, file_max_mb: 500, extensions: true, providers: 'full',
      backups: Object.freeze({ every_days: 1, keep_min: 3, keep_max: 5 }),
    }),
  }),
});

export function numbersPath(dataDir) {
  return path.join(dataDir, 'jobs', 'numbers.json');
}

export function cloneNumbers(source = DEFAULT_NUMBERS) {
  return structuredClone(source);
}

function mergeTariff(base, patch) {
  if (!patch) return base;
  const next = { ...base, ...patch };
  if (patch.backups === null) next.backups = null;
  else if (patch.backups) next.backups = { ...(base?.backups || {}), ...patch.backups };
  return next;
}

export function mergeNumbers(base, patch) {
  const next = { ...base, ...patch };
  next.warn_days = patch?.warn_days || base.warn_days;
  next.vm = { ...base.vm, ...(patch?.vm || {}) };
  next.tariffs = { ...base.tariffs };
  for (const [id, value] of Object.entries(patch?.tariffs || {})) {
    next.tariffs[id] = mergeTariff(base.tariffs?.[id], value);
  }
  return next;
}

export async function readNumbers(dataDir) {
  const stored = await readJson(numbersPath(dataDir), null);
  if (!stored) return cloneNumbers();
  return mergeNumbers(cloneNumbers(), stored);
}

export async function writeNumbers(dataDir, patch) {
  const next = mergeNumbers(await readNumbers(dataDir), patch);
  await writeJsonAtomic(numbersPath(dataDir), next);
  return next;
}
