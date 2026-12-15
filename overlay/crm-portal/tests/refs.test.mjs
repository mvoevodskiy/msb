import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createPortalDesk, newRefCode, cleanRef } from '../portal-desk.mjs';
import { migratePortal } from '../portal-schema.mjs';

// Бронь сервера пула из экрана CRM «Клиенты и ссылки» (замена bin/ref-link.mjs).
function desk(servers, site = 'https://aide.win') {
  const db = new DatabaseSync(':memory:');
  migratePortal(db);
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const key = (init.method || 'GET') + ' ' + new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ key, body });
    if (key === 'GET /v1/pools/servers') return { ok: true, status: 200, json: async () => ({ records: servers }) };
    if (key === 'POST /v1/pools/servers/reserve') {
      const row = servers.find((item) => item.id === body.id);
      if (!row) return { ok: false, status: 404, json: async () => ({ error: 'not_found' }) };
      row.reserved_for = body.reserved_for;
      return { ok: true, status: 200, json: async () => row };
    }
    return { ok: false, status: 404, json: async () => ({ error: 'not_found' }) };
  };
  return { db, calls, desk: createPortalDesk({ db, config: { portalJobsUrl: 'http://portal.test', portalServiceToken: 's', sitePublicUrl: site }, fetchImpl }) };
}

test('new reserve codes have the Portal format and are accepted by invites', () => {
  const seen = new Set();
  for (let i = 0; i < 200; i += 1) {
    const code = newRefCode();
    assert.match(code, /^r-[a-z2-7]{26}$/);
    assert.equal(cleanRef(code), code);
    seen.add(code);
  }
  assert.equal(seen.size, 200);
});

test('a free pool server gets a reserve code and a site link, journaled', async () => {
  const w = desk([{ id: 'srv1', host: '10.0.0.1', status: 'free', reserved_for: null }]);
  const made = await w.desk.reserveServer({ serverId: 'srv1', plan: 'max', actor: 'op' });
  assert.match(made.code, /^r-[a-z2-7]{26}$/);
  assert.equal(made.host, '10.0.0.1');
  assert.equal(made.url, 'https://aide.win/?ref=' + made.code + '&plan=max');
  assert.deepEqual(w.calls.at(-1), { key: 'POST /v1/pools/servers/reserve', body: { id: 'srv1', reserved_for: 'tag:' + made.code } });
  const row = w.db.prepare("SELECT job_type AS type, job_id AS job, actor FROM portal_journal ORDER BY id DESC").get();
  assert.deepEqual({ ...row }, { type: 'ref_reserved', job: 'srv1', actor: 'op' });
  // Код годится для ссылки-приглашения.
  const invite = w.desk.createInvite({ tariffId: 'max', ref: made.code, note: 'TEST бронь' });
  assert.equal(invite.reserved, true);
});

test('busy, unknown or already reserved servers are refused unless replacement is confirmed', async () => {
  const w = desk([
    { id: 'busy', host: 'h1', status: 'held', reserved_for: null },
    { id: 'tagged', host: 'h2', status: 'free', reserved_for: 'tag:r-' + 'a'.repeat(26) },
  ]);
  await assert.rejects(w.desk.reserveServer({ serverId: '' }), (err) => err.code === 'BAD_SERVER');
  await assert.rejects(w.desk.reserveServer({ serverId: 'nope' }), (err) => err.code === 'UNKNOWN_SERVER');
  await assert.rejects(w.desk.reserveServer({ serverId: 'busy' }), (err) => err.code === 'SERVER_BUSY');
  await assert.rejects(w.desk.reserveServer({ serverId: 'tagged' }), (err) => err.code === 'SERVER_RESERVED');
  assert.equal(w.calls.some((call) => call.key === 'POST /v1/pools/servers/reserve'), false);
  const replaced = await w.desk.reserveServer({ serverId: 'tagged', force: true });
  assert.notEqual(replaced.code, 'r-' + 'a'.repeat(26));
});

test('dropping a reservation clears it on the Portal and is journaled', async () => {
  const servers = [{ id: 'srv1', host: 'h', status: 'free', reserved_for: 'tag:r-' + 'b'.repeat(26) }];
  const w = desk(servers);
  assert.deepEqual(await w.desk.dropReserve({ serverId: 'srv1', actor: 'op' }), { serverId: 'srv1', dropped: true });
  assert.equal(servers[0].reserved_for, null);
  assert.equal(w.db.prepare("SELECT job_type AS type FROM portal_journal").get().type, 'ref_dropped');
  await assert.rejects(w.desk.dropReserve({ serverId: 'ghost' }), (err) => err.status === 404);
});

test('without a public site address the code is still returned, the link is empty', async () => {
  const w = desk([{ id: 'srv1', host: 'h', status: 'free', reserved_for: null }], '');
  const made = await w.desk.reserveServer({ serverId: 'srv1' });
  assert.equal(made.url, '');
  assert.match(made.code, /^r-/);
});
