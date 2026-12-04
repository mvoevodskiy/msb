// Намерение включить тариф. Срок ещё не идёт: его поставит готовность бота или повторная активация.
// Вход: каталог данных. Выход: запись намерения. Проверка: tests/grant.test.mjs.

import path from 'node:path';
import { readJson, writeJsonAtomic } from '../util.mjs';

export function createGrants(dataDir) {
  const file = path.join(dataDir, 'jobs', 'grants.json');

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
      if (idx >= 0) rows[idx] = row;
      else rows.push(row);
      await writeJsonAtomic(file, rows);
      return row;
    },
  };
}
