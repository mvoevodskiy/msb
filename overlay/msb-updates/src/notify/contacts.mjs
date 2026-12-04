// Адрес доставки установки. Имя Telegram само по себе адресом не является.
// Вход: каталог данных. Выход: почта и чат. Проверка: tests/notify.test.mjs.

import path from 'node:path';
import { readJson, writeJsonAtomic } from '../util.mjs';

export function emailOf(value) {
  const text = String(value || '').trim();
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(text) ? text : '';
}

export function createContacts(dataDir) {
  const file = path.join(dataDir, 'jobs', 'contacts.json');

  async function all() {
    const data = await readJson(file, []);
    return Array.isArray(data) ? data : [];
  }

  return {
    async get(installationId) {
      return (await all()).find((item) => item.installation_id === installationId) || null;
    },
    async save(row) {
      const rows = await all();
      const idx = rows.findIndex((item) => item.installation_id === row.installation_id);
      const next = idx >= 0 ? { ...rows[idx], ...row } : row;
      if (idx >= 0) rows[idx] = next;
      else rows.push(next);
      await writeJsonAtomic(file, rows);
      return next;
    },
  };
}
