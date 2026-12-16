// Копия клиентов и установок Установщика в таблицы Портала.
// Вход: запись без токена бота и без токена площадки. Выход: строки clients и installations.
// Без PORTAL_DATABASE_URL ничего не пишет. Проверка: tests/crm.test.mjs.

import { randomUUID } from 'node:crypto';

export function createDirectorySync(portal) {
  async function save(kind, rec) {
    if (!portal?.enabled || !rec) return;
    await portal.withTransaction(async (query) => {
      if (kind === 'client') {
        await upsertClient(query, rec);
        return;
      }
      if (kind === 'installation') await upsertInstallation(query, rec);
    });
  }

  async function backfill(store) {
    if (!portal?.enabled) return;
    for (const client of await store.listClients()) await save('client', client);
    for (const installation of await store.listInstallations()) await save('installation', installation);
  }

  return { save, backfill };
}

async function upsertClient(query, rec) {
  await query(
    `INSERT INTO clients (id, tg_user_id, username, name, channel)
     VALUES ($1, $2, $3, $4, 'telegram')
     ON CONFLICT (channel, tg_user_id) DO UPDATE
       SET username = EXCLUDED.username,
           name = EXCLUDED.name,
           updated_at = now()`,
    [randomUUID(), Number(rec.tg_user_id), rec.username || null, rec.name || null],
  );
}

async function upsertInstallation(query, rec) {
  await upsertClient(query, {
    tg_user_id: rec.owner_tg_user_id,
    username: rec.owner_username,
    name: rec.owner_name,
  });
  const client = await query(
    `SELECT id FROM clients WHERE tg_user_id = $1 AND channel = 'telegram'`,
    [Number(rec.owner_tg_user_id)],
  );
  await query(
    `INSERT INTO installations
       (id, client_id, owner_tg_user_id, origin, provider, host, status, archived_at, archived_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (id) DO UPDATE
       SET client_id = EXCLUDED.client_id,
           owner_tg_user_id = EXCLUDED.owner_tg_user_id,
           origin = EXCLUDED.origin,
           provider = EXCLUDED.provider,
           host = EXCLUDED.host,
           status = EXCLUDED.status,
           archived_at = EXCLUDED.archived_at,
           archived_by = EXCLUDED.archived_by,
           updated_at = now()`,
    [
      rec.id,
      client.rows[0]?.id || null,
      Number(rec.owner_tg_user_id),
      rec.origin || 'setup',
      rec.provider || null,
      rec.host || null,
      rec.status || 'creating',
      rec.archived_at || null,
      rec.archived_at ? (rec.archived_by || null) : null,
    ],
  );
}
