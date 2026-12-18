import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createPortalDesk } from '../portal-desk.mjs';
import { migratePortal } from '../portal-schema.mjs';

// Обновление ботов из CRM: bot_update проходит в Портал, «Обновить все боты» ставит bot_update_all и пишет журнал.
function world() {
  const db = new DatabaseSync(':memory:');
  migratePortal(db);
  db.prepare("INSERT INTO portal_customers (id, name, created_at) VALUES (1, 'Клиент', 'now')").run();
  db.prepare("INSERT INTO portal_installations (id, customer_id, tariff_id, period_end, status, created_at) VALUES ('srv_a', 1, 'max', '', 'ready', 'now')").run();
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const key = (init.method || 'GET') + ' ' + new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ key, body });
    const reply = (status, out) => ({ ok: status < 400, status, json: async () => out });
    if (key === 'GET /v1/install/installations') {
      return reply(200, { latestCoreVersion: '0.3.4-f349ba1', installations: [{ id: 'srv_a', host: '10.0.0.1', coreVersion: '0.3.3-9f3c93e', latestCoreVersion: '0.3.4-f349ba1', updateAvailable: true }] });
    }
    if (key === 'GET /v1/jobs/notices') return reply(200, { notices: [], subscriptions: [] });
    if (key === 'POST /v1/install/actions') {
      if (body.action === 'bot_update') return reply(200, { intentId: 'intent_1', installation: { id: 'srv_a' } });
      if (body.action === 'bot_update_all') {
        return reply(200, { latestCoreVersion: '0.3.4-f349ba1', queued: [{ id: 'srv_a', intentId: 'intent_2' }], upToDate: [], skipped: [{ id: 'srv_b', reason: 'no_host' }], counts: { queued: 1, upToDate: 0, skipped: 1 } });
      }
    }
    return reply(404, { error: 'not_found' });
  };
  const desk = createPortalDesk({
    db,
    config: { portalJobsUrl: 'http://portal.test', portalServiceToken: 'service-token' },
    fetchImpl,
  });
  return { db, desk, calls };
}

test('bot_update is allowed and versions reach the installations list', async () => {
  const { desk, calls } = world();
  const list = await desk.list();
  assert.equal(list.latestCoreVersion, '0.3.4-f349ba1');
  assert.equal(list.installations.find((row) => row.id === 'srv_a').installer.coreVersion, '0.3.3-9f3c93e');
  const out = await desk.act({ type: 'bot_update', installationId: 'srv_a', actor: 'operator' });
  assert.equal(out.intentId, 'intent_1');
  assert.ok(calls.some((c) => c.body?.action === 'bot_update'));
  assert.ok(!calls.some((c) => c.key === 'POST /v1/jobs'), 'bot_update does not create a separate job');
});

test('update all bots proxies bot_update_all and journals queued updates', async () => {
  const { db, desk, calls } = world();
  const out = await desk.updateAllBots({ actor: 'operator' });
  assert.deepEqual(out.counts, { queued: 1, upToDate: 0, skipped: 1 });
  assert.equal(out.latestCoreVersion, '0.3.4-f349ba1');
  assert.ok(calls.some((c) => c.body?.action === 'bot_update_all'));
  const rows = db.prepare("SELECT job_type AS jobType FROM portal_journal WHERE installation_id='srv_a'").all();
  assert.ok(rows.some((row) => row.jobType === 'bot_update'));
});
