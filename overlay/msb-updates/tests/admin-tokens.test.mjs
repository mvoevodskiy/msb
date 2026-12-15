import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import http from 'node:http';
import { once } from 'node:events';
import { createAuthStore } from '../src/store/auth.mjs';
import { handleAdminTokens } from '../src/api/admin-tokens.mjs';
import { createAgentAuthStore } from '../src/pools/agent-auth.mjs';

async function server(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msb-admin-tokens-'));
  const auth = createAuthStore(dataDir);
  await auth.init();
  const ctx = { auth, config: { dataDir, portalServiceToken: 'svc-token' } };
  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (!(await handleAdminTokens(req, res, url, ctx))) res.writeHead(404).end('{}');
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  t.after(() => srv.close());
  const base = 'http://127.0.0.1:' + srv.address().port;
  const call = async (method, p, body, token = 'svc-token') => {
    const r = await fetch(base + p, { method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return [r.status, await r.json()];
  };
  return { call, auth, dataDir };
}

test('tokens: only the service token gets in', async (t) => {
  const { call } = await server(t);
  assert.equal((await call('GET', '/v1/admin/tokens', null, 'wrong'))[0], 401);
});

test('tokens: issue shows the plaintext once, list never shows hashes or plaintext, revoke works', async (t) => {
  const { call, auth } = await server(t);
  const [s, issued] = await call('POST', '/v1/admin/tokens', { tg_user_id: 1857089, kind: 'admin_publish' });
  assert.equal(s, 201);
  assert.match(issued.token, /^[A-Za-z0-9_-]{40,}$/);
  assert.equal('token_hash' in issued.meta, false);
  assert.ok(issued.meta.scopes.includes('core:publish'));
  const resolved = await auth.resolveBearer(issued.token);
  assert.equal(resolved.token_id, issued.meta.token_id);
  const [, list] = await call('GET', '/v1/admin/tokens');
  const text = JSON.stringify(list);
  assert.equal(text.includes(issued.token), false);
  assert.equal(text.includes('token_hash'), false);
  assert.equal(list.records.length, 1);
  assert.ok(list.kinds.includes('install_box'));
  const [rs, revoked] = await call('POST', '/v1/admin/tokens/revoke', { token_id: issued.meta.token_id });
  assert.equal(rs, 200);
  assert.ok(revoked.revoked_at);
  assert.equal(await auth.resolveBearer(issued.token), null);
  assert.equal((await call('POST', '/v1/admin/tokens/revoke', { token_id: 'tok_' + '0'.repeat(24) }))[0], 404);
});

test('tokens: junk input is refused, web sessions are hidden by default', async (t) => {
  const { call, auth } = await server(t);
  assert.deepEqual(await call('POST', '/v1/admin/tokens', { tg_user_id: 'abc' }), [400, { error: 'bad_tg' }]);
  assert.deepEqual(await call('POST', '/v1/admin/tokens', { tg_user_id: 1, kind: 'root' }), [400, { error: 'bad_kind' }]);
  assert.deepEqual(await call('POST', '/v1/admin/tokens', { tg_user_id: 1, scopes: ['everything'] }), [400, { error: 'bad_scope' }]);
  await auth.issueToken({ tgUserId: 5, kind: 'web_session', scopes: ['core:read'] });
  assert.equal((await call('GET', '/v1/admin/tokens'))[1].records.length, 0);
  assert.equal((await call('GET', '/v1/admin/tokens?sessions=1'))[1].records.length, 1);
});

test('agent auth list carries a fingerprint, never the file contents', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msb-auth-print-'));
  const store = createAgentAuthStore(dataDir);
  const secret = JSON.stringify({ accessToken: 'very-secret-value' });
  await store.add({ agent: 'grok', label: 'L', files: [{ path: '.grok/auth.json', content_b64: Buffer.from(secret).toString('base64') }] });
  const [row] = await store.list();
  assert.match(row.fingerprint, /^[a-f0-9]{12}$/);
  assert.equal(JSON.stringify(row).includes('very-secret-value'), false);
});
