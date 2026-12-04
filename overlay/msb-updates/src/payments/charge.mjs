// Продление подписки по правилам lead-finder: две попытки, третьей нет.
// Сохранённая карта списывается сама. Без неё в окне продления открывается разовая ссылка.
// Отвязка не зовёт банк: RebillId стирается из этой записи и не копируется обратно.
// Проверка: tests/charge.test.mjs.

import path from 'node:path';
import { readJson, writeJsonAtomic } from '../util.mjs';

const HOUR_MS = 60 * 60 * 1000;

export function renewalStep({
  now,
  periodEnd,
  attempts = 0,
  autoRenew = true,
  hasRebill = false,
  pending = false,
  renewBeforeHours = 24,
}) {
  if (pending || Number(attempts) >= 2) return 'not_due';
  const end = new Date(periodEnd).getTime();
  const current = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const window = Number(renewBeforeHours) * HOUR_MS;
  const first = current >= end - window && current < end && Number(attempts) === 0;
  const second = current >= end && current < end + window && Number(attempts) === 1;
  if (!first && !second) return 'not_due';
  if (autoRenew !== false && hasRebill) return 'charge';
  if (autoRenew !== false) return 'parent_init';
  return 'pay_link';
}

export function createChargeState(dataDir) {
  const file = path.join(dataDir, 'jobs', 'charges.json');

  async function all() {
    const data = await readJson(file, []);
    return Array.isArray(data) ? data : [];
  }

  function blank(installationId) {
    return {
      installation_id: installationId,
      attempts: 0,
      rebill_id: null,
      auto_renew: true,
      pending_payment_id: null,
      paid_payment_id: null,
      bound_payment_id: null,
      forgotten_payment_id: null,
      rebill_forgotten: false,
    };
  }

  return {
    async get(installationId) {
      const found = (await all()).find((item) => item.installation_id === installationId);
      return found ? { ...found } : blank(installationId);
    },
    async save(row) {
      const rows = await all();
      const idx = rows.findIndex((item) => item.installation_id === row.installation_id);
      if (idx >= 0) rows[idx] = row;
      else rows.push(row);
      await writeJsonAtomic(file, rows);
      return row;
    },
  };
}

export async function forgetRebill(charges, installationId) {
  const state = await charges.get(installationId);
  state.forgotten_payment_id = state.bound_payment_id || state.paid_payment_id || state.forgotten_payment_id || '';
  state.rebill_id = null;
  state.bound_payment_id = null;
  state.auto_renew = false;
  state.rebill_forgotten = true;
  await charges.save(state);
  return { forgotten: true };
}
