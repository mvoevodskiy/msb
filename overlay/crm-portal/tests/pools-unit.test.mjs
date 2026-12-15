import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createPortalDesk } from '../portal-desk.mjs';
import { migratePortal } from '../portal-schema.mjs';

function desk(routes) {
  const db = new DatabaseSync(':memory:');
  migratePortal(db);
  db.prepare("INSERT INTO portal_customers(id, name, created_at) VALUES (1, 'A', 'now')").run();
  db.prepare("INSERT INTO portal_installations(id, customer_id, tariff_id, status, created_at) VALUES ('site_a', 1, 'full', 'paid', 'now')").run();
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const key = (init.method || 'GET') + ' ' + u.pathname;
    calls.push({ key, body: init.body ? JSON.parse(init.body) : null, auth: init.headers.authorization });
    const hit = routes[key];
    const [status, body] = typeof hit === 'function' ? hit(calls.at(-1).body) : hit || [404, { error: 'not_found' }];
    return { ok: status < 400, status, json: async () => body };
  };
  return { db, calls, desk: createPortalDesk({ db, config: { portalJobsUrl: 'http://portal.test', portalServiceToken: 'svc' }, fetchImpl }) };
}

test('site sync passes the ready status and the one-time start link through', async () => {
  const w = desk({
    'POST /v1/payments/tbank/sync': [200, {
      status: 'confirmed', subscription: { tariff_id: 'full', period_end: '2027-01-13' },
      provision: { status: 'ready', error: null, missing: [], bot_username: 'aide_bot', bot_link: 'https://t.me/aide_bot', start_link: 'https://t.me/aide_bot?start=abcdefghijklmnopqrstuvwxyz012345' },
    }],
  });
  const result = await w.desk.syncSiteOrder({ installationId: 'site_a' });
  assert.equal(result.status, 'ready');
  assert.equal(result.startLink, 'https://t.me/aide_bot?start=abcdefghijklmnopqrstuvwxyz012345');
  assert.equal(result.botLink, 'https://t.me/aide_bot');
  assert.equal(result.botUsername, 'aide_bot');
  // Срок тарифа открыт — карточка CRM сама переходит в active, сайт по-прежнему видит ready.
  assert.equal(w.db.prepare("SELECT status FROM portal_installations WHERE id='site_a'").get().status, 'active');
});

test('pool calls go to the Portal with the service token and are journaled', async () => {
  const w = desk({
    'GET /v1/pools': [200, { servers: { total: 1, free: 1, held: 0 }, platform: { enabled: false } }],
    'POST /v1/pools/servers': (body) => [201, { id: 'srv1', host: body.host, status: 'free' }],
    'POST /v1/pools/remove': [409, { error: 'not_free' }],
    'POST /v1/pools/release': (body) => [200, { released: Boolean(body.installation_id) }],
    'POST /v1/pools/platform': (body) => [200, { enabled: true, provider: body.provider, token_set: true }],
  });
  assert.equal((await w.desk.pools()).servers.free, 1);
  assert.equal((await w.desk.poolAdd('servers', { host: '203.0.113.5', actor: 'op' })).id, 'srv1');
  assert.deepEqual(w.calls[1].body, { host: '203.0.113.5' });
  assert.equal(w.calls[1].auth, 'Bearer svc');
  await assert.rejects(() => w.desk.poolChange('remove', { kind: 'servers', id: 'srv1' }), (err) => err.status === 409 && err.code === 'not_free');
  assert.equal((await w.desk.poolChange('release', { kind: 'servers', installationId: 'site_a' })).released, true);
  await assert.rejects(() => w.desk.poolAdd('cards', {}), (err) => err.code === 'BAD_POOL');
  const platform = await w.desk.poolPlatform({ provider: 'netangels', token: 'secret-token', mode: 'replace' });
  assert.equal(JSON.stringify(platform).includes('secret-token'), false);
  const journal = w.db.prepare('SELECT job_type FROM portal_journal').all().map((row) => row.job_type);
  assert.deepEqual(journal, ['pool_add', 'pool_release']);
});

test('pool errors from the Portal come back as readable Russian messages', async () => {
  const w = desk({
    'POST /v1/pools/bots': [400, { error: 'bad_bot' }],
    'POST /v1/pools/models': [409, { error: 'dup_model' }],
    'POST /v1/pools/platform': [400, { error: 'hoster_rejected' }],
    'GET /v1/pools/models': [200, { records: [{ id: 'model1', label: 'Ключ', fingerprint: 'abc', status: 'free' }] }],
  });
  await assert.rejects(() => w.desk.poolAdd('bots', { label: 'b', secret: 'x' }), (err) => err.status === 400 && /токен Telegram-бота/.test(err.message));
  await assert.rejects(() => w.desk.poolAdd('models', { label: 'm', secret: 'k' }), (err) => err.status === 409 && /уже есть/.test(err.message));
  await assert.rejects(() => w.desk.poolPlatform({ provider: 'netangels', token: 't' }), (err) => /Хостер не принял/.test(err.message));
  assert.equal((await w.desk.poolList('models')).records[0].fingerprint, 'abc');
});
