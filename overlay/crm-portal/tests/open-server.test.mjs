import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createPortalDesk } from '../portal-desk.mjs';
import { migratePortal } from '../portal-schema.mjs';

// «Настроить свой сервер» дважды на тот же адрес: Портал отдаёт ту же установку, CRM не падает 500 и не плодит клиентов.
function world({ fail = null } = {}) {
  const db = new DatabaseSync(':memory:');
  migratePortal(db);
  let n = 0;
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname;
    const reply = (status, out) => ({ ok: status < 400, status, json: async () => out });
    if (path === '/v1/install/actions') {
      if (fail) return reply(fail.status, { error: fail.code });
      n += 1;
      return reply(200, { installation: { id: 'srv_same', status: 'creating', reused: n > 1 }, intentId: 'intent_' + n });
    }
    return reply(404, { error: 'not_found' });
  };
  const desk = createPortalDesk({ db, config: { portalJobsUrl: 'http://portal.test', portalServiceToken: 's' }, fetchImpl });
  return { db, desk };
}
const body = { action: 'setup', name: 'msb-aov', host: '192.168.33.204', sshUser: 'iia-admin', shared: false, actor: 'op' };

test('repeated setup of the same host returns the existing installation instead of a PRIMARY KEY 500', async () => {
  const w = world();
  const first = await w.desk.openServer({ ...body });
  const second = await w.desk.openServer({ ...body });
  assert.equal(second.installationId, first.installationId);
  assert.equal(second.customerId, first.customerId);
  assert.equal(second.reused, true);
  assert.equal(w.db.prepare('SELECT COUNT(*) AS c FROM portal_customers').get().c, 1);
  assert.equal(w.db.prepare('SELECT COUNT(*) AS c FROM portal_installations').get().c, 1);
  assert.equal(w.db.prepare("SELECT COUNT(*) AS c FROM portal_journal WHERE job_type='setup'").get().c, 2);
});

test('a refused setup leaves no empty client behind and keeps the Portal status', async () => {
  const w = world({ fail: { status: 400, code: 'bad_host' } });
  await assert.rejects(() => w.desk.openServer({ ...body }), (err) => err.status === 400);
  assert.equal(w.db.prepare('SELECT COUNT(*) AS c FROM portal_customers').get().c, 0);
});
