import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createPortalDesk } from '../portal-desk.mjs';
import { migratePortal } from '../portal-schema.mjs';

// Авторизации агентов и токены Портала из экрана CRM (замена bin/agent-auth.mjs и bin/tokens.mjs).
function desk(routes) {
  const db = new DatabaseSync(':memory:');
  migratePortal(db);
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const key = (init.method || 'GET') + ' ' + new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ key, body });
    const hit = routes[key];
    const [status, out] = typeof hit === 'function' ? hit(body) : hit || [404, { error: 'not_found' }];
    return { ok: status < 400, status, json: async () => out };
  };
  return { db, calls, desk: createPortalDesk({ db, config: { portalJobsUrl: 'http://portal.test', portalServiceToken: 's' }, fetchImpl }) };
}
const journal = (db) => db.prepare('SELECT job_type AS t, job_id AS j FROM portal_journal ORDER BY id').all().map((r) => r.t + ':' + r.j);

test('auth files go to the Portal as is, only metadata comes back and the journal has no content', async () => {
  const w = desk({
    'GET /v1/pools/auths': [200, { records: [{ id: 'auth_abcd', agent: 'grok', status: 'available', fingerprint: '0123456789ab' }], summary: {} }],
    'POST /v1/pools/auths': (body) => [201, { id: 'auth_new1', agent: body.agent, label: body.label, status: 'available' }],
    'POST /v1/pools/auths/release': (body) => body.force ? [200, { id: body.id, status: 'available' }] : [409, { error: 'assigned' }],
    'POST /v1/pools/auths/remove': [409, { error: 'assigned' }],
  });
  assert.equal((await w.desk.auths()).records[0].fingerprint, '0123456789ab');
  const content = Buffer.from('{"token":"top-secret"}').toString('base64');
  const added = await w.desk.authAdd({ agent: 'grok', label: 'Мой grok', files: [{ path: '.grok/auth.json', content_b64: content, extra: 1 }], actor: 'op' });
  assert.equal(added.id, 'auth_new1');
  assert.deepEqual(w.calls[1].body, { agent: 'grok', label: 'Мой grok', files: [{ path: '.grok/auth.json', content_b64: content }] });
  await assert.rejects(() => w.desk.authChange('release', { id: 'auth_abcd' }), (err) => err.status === 409 && /освободите/.test(err.message));
  assert.equal((await w.desk.authChange('release', { id: 'auth_abcd', force: true })).status, 'available');
  await assert.rejects(() => w.desk.authChange('remove', { id: 'auth_abcd' }), (err) => err.status === 409);
  await assert.rejects(() => w.desk.authChange('remove', { id: '../etc' }), (err) => err.code === 'UNKNOWN_AUTH');
  assert.deepEqual(journal(w.db), ['auth_add:grok:auth_new1', 'auth_release:auth_abcd']);
  assert.equal(JSON.stringify(w.db.prepare('SELECT * FROM portal_journal').all()).includes('top-secret'), false);
});

test('tokens: issue passes tg, kind and scopes; the plaintext is not journaled; revoke goes by id', async () => {
  const w = desk({
    'GET /v1/admin/tokens': [200, { records: [{ token_id: 'tok_1', kind: 'install_box' }], kinds: ['install_box'], scopes: ['core:read'] }],
    'POST /v1/admin/tokens': (body) => body.tg_user_id > 0 ? [201, { token: 'PLAINTEXT-TOKEN', meta: { token_id: 'tok_2', kind: body.kind, scopes: body.scopes || ['core:read'] } }] : [400, { error: 'bad_tg' }],
    'POST /v1/admin/tokens/revoke': (body) => [200, { token_id: body.token_id, revoked_at: 'now' }],
  });
  assert.equal((await w.desk.tokens()).records.length, 1);
  const issued = await w.desk.tokenIssue({ tgUserId: '1857089', kind: 'admin_publish', scopes: ['core:read'], actor: 'op' });
  assert.equal(issued.token, 'PLAINTEXT-TOKEN');
  assert.deepEqual(w.calls[1].body, { tg_user_id: 1857089, kind: 'admin_publish', scopes: ['core:read'] });
  await assert.rejects(() => w.desk.tokenIssue({ tgUserId: 'x' }), (err) => err.status === 400 && /Telegram ID/.test(err.message));
  assert.equal((await w.desk.tokenRevoke({ tokenId: 'tok_2' })).revoked_at, 'now');
  assert.deepEqual(journal(w.db), ['token_issue:tok_2', 'token_revoke:tok_2']);
  assert.equal(JSON.stringify(w.db.prepare('SELECT * FROM portal_journal').all()).includes('PLAINTEXT'), false);
});

test('installationAgentAuths returns summary and slots without secrets; applyAgentAuth proxies, journals, and blocks archived', async () => {
  const w = desk({
    'GET /v1/pools/auths': [200, {
      records: [
        { id: 'auth_cur1', agent: 'cursor', label: 'Cursor A', status: 'available', fingerprint: 'aaaa1111bbbb', uses: 0, secret: 'DO_NOT_LEAK' },
        { id: 'auth_cod1', agent: 'codex', label: 'Codex B', status: 'assigned', installation_id: 'srv_1', delivered_at: '2026-12-18T01:00:00Z', fingerprint: 'cccc2222dddd', uses: 2 },
      ],
      summary: {
        cursor: { total: 1, available: 1, assigned: 0, dirty: 0 },
        codex: { total: 1, available: 0, assigned: 1, dirty: 0 },
      },
    }],
    'POST /v1/install/actions': (body) => {
      if (body.agent === 'grok') return [409, { error: 'no_auth_slot' }];
      return [200, {
        slot: { id: 'auth_cur1', agent: body.agent || 'cursor', label: 'Cursor A', status: 'assigned', delivered_at: '2026-12-18T02:00:00Z' },
        reused: false,
        installation: { id: body.installationId, host: '10.0.0.10', agentAuths: [{ id: 'auth_cur1', agent: 'cursor' }] },
      }];
    },
  });
  w.db.prepare("INSERT INTO portal_customers(name, created_at) VALUES('Клиент', '2026-12-18T00:00:00Z')").run();
  w.db.prepare("INSERT INTO portal_installations(id, customer_id, tariff_id, period_end, status, created_at) VALUES('srv_1', 1, 'full', '', 'ready', '2026-12-18T00:00:00Z')").run();

  const view = await w.desk.installationAgentAuths({ installationId: 'srv_1' });
  assert.deepEqual(view.agents, ['cursor', 'grok', 'codex', 'claude']);
  assert.equal(view.summary.cursor.available, 1);
  assert.equal(view.summary.grok.available, 0);
  assert.equal(view.assigned.length, 1);
  assert.equal(view.assigned[0].id, 'auth_cod1');
  assert.equal(view.available.length, 1);
  assert.equal(view.available[0].id, 'auth_cur1');
  assert.equal(JSON.stringify(view).includes('DO_NOT_LEAK'), false);

  const applied = await w.desk.applyAgentAuth({ installationId: 'srv_1', agent: 'cursor', actor: 'mihail' });
  assert.equal(applied.slot.id, 'auth_cur1');
  assert.equal(applied.reused, false);
  assert.equal(applied.installer.agentAuths[0].id, 'auth_cur1');
  assert.deepEqual(journal(w.db), ['agent_auth_apply:auth_cur1']);

  await assert.rejects(
    () => w.desk.applyAgentAuth({ installationId: 'srv_1', agent: 'grok', actor: 'mihail' }),
    (e) => e.status === 409 && /нет свободных слотов/.test(e.message)
  );
  await assert.rejects(
    () => w.desk.applyAgentAuth({ installationId: 'srv_1', agent: 'vim', actor: 'mihail' }),
    (e) => e.status === 400 && e.code === 'BAD_AGENT'
  );

  w.db.prepare("UPDATE portal_installations SET archived_at='2026-12-18T03:00:00Z' WHERE id='srv_1'").run();
  await assert.rejects(
    () => w.desk.applyAgentAuth({ installationId: 'srv_1', agent: 'cursor', actor: 'mihail' }),
    (e) => e.status === 409 && e.code === 'ARCHIVED_READONLY'
  );
});

