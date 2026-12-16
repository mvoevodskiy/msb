import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAgentAuthStore } from '../src/pools/agent-auth.mjs';
import { createLoginSessions } from '../src/pools/login-sessions.mjs';
import { handlePools } from '../src/pools/http.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(here, 'fixtures', 'agent-login', 'bin', 'fake-cli.mjs');
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function setup({ modes = {}, deliver = null, ...opts } = {}) {
  const dataDir = tmp('msb-login-data-');
  const baseDir = tmp('msb-login-run-');
  const store = createAgentAuthStore(dataDir);
  const sessions = createLoginSessions({
    store, dataDir, baseDir, deliver, log: () => {},
    resolveCommand: async (agent) => (modes[agent] === 'missing' ? null : [FAKE, modes[agent] || 'cursor-ok']),
    ...opts,
  });
  return { dataDir, baseDir, store, sessions };
}

async function waitFor(fn, pred, ms = 8000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (pred(last)) return last;
    await sleep(50);
  }
  return last;
}
const terminal = (v) => ['success', 'failed', 'expired', 'cancelled'].includes(v.state);
const auditRows = (dataDir) => {
  const file = path.join(dataDir, 'pools', 'auth-login', 'audit.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
};

test('cursor login: link shown, success stores a new slot, HOME removed, audit without link', async () => {
  const { dataDir, baseDir, store, sessions } = setup();
  const started = await sessions.start({ agent: 'cursor', label: 'acc1', actor: 'misha' });
  assert.equal(started.state, 'starting');
  const shown = await waitFor(() => sessions.get(started.session_id, 'misha'), (v) => v.state === 'awaiting_user');
  assert.match(shown.url, /^https:\/\/cursor\.com\/loginDeepControl/);
  assert.ok(shown.expires_at);
  const done = await waitFor(() => sessions.get(started.session_id, 'misha'), terminal);
  assert.equal(done.state, 'success');
  assert.match(done.auth_id, /^auth_/);
  const list = await store.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].label, 'acc1');
  assert.deepEqual(fs.readdirSync(baseDir), []);
  const rows = auditRows(dataDir);
  assert.deepEqual(rows.map((r) => r.event), ['auth_login_started', 'auth_login_success']);
  assert.equal(rows[1].actor, 'misha');
  assert.equal(rows[1].auth_id, done.auth_id);
  assert.equal(JSON.stringify(rows).includes('loginDeepControl'), false);
});

test('artifacts are shown only to the initiator', async () => {
  const { sessions } = setup();
  const started = await sessions.start({ agent: 'cursor', actor: 'misha' });
  const shown = await waitFor(() => sessions.get(started.session_id, 'misha'), (v) => v.url);
  assert.ok(shown.url);
  const other = sessions.get(started.session_id, 'operator2');
  assert.equal(other.url, undefined);
  assert.equal(other.artifacts_hidden, true);
  await sessions.cancel(started.session_id);
});

test('limits: one active session per agent, three total; same person restarts own session', async () => {
  const { sessions } = setup({ modes: { cursor: 'hang' } });
  const a = await sessions.start({ agent: 'cursor', actor: 'op1' });
  await assert.rejects(sessions.start({ agent: 'cursor', actor: 'op2' }), /login_agent_busy/);
  const again = await sessions.start({ agent: 'cursor', actor: 'op1' });
  assert.equal((await waitFor(() => sessions.get(a.session_id), terminal)).state, 'cancelled');
  await sessions.start({ agent: 'codex', actor: 'op1' });
  await sessions.start({ agent: 'grok', actor: 'op1' });
  await assert.rejects(sessions.start({ agent: 'claude', actor: 'op1' }), /login_limit/);
  await sessions.cancel(again.session_id);
  await sessions.shutdown();
});

test('cancel ends the session and cleans the HOME', async () => {
  const { baseDir, sessions } = setup({ modes: { cursor: 'hang' } });
  const s = await sessions.start({ agent: 'cursor', actor: 'op1' });
  const c = await sessions.cancel(s.session_id, 'op1');
  assert.equal(c.state, 'cancelled');
  assert.deepEqual(fs.readdirSync(baseDir), []);
});

test('hard timeout → expired; missing CLI → cli_missing; exit 0 without file → no_credentials', async () => {
  const t = setup({ modes: { cursor: 'hang' }, hardTimeoutMs: 600 });
  const s = await t.sessions.start({ agent: 'cursor' });
  const done = await waitFor(() => t.sessions.get(s.session_id), terminal);
  assert.equal(done.state, 'expired');

  const m = setup({ modes: { codex: 'missing' } });
  await assert.rejects(m.sessions.start({ agent: 'codex' }), /cli_missing/);

  const n = setup({ modes: { cursor: 'no-file' } });
  const s3 = await n.sessions.start({ agent: 'cursor' });
  const d3 = await waitFor(() => n.sessions.get(s3.session_id), terminal);
  assert.equal(d3.state, 'failed');
  assert.equal(d3.error, 'no_credentials');
  assert.equal((await n.store.list()).length, 0);
});

test('no link within the parse timeout → failed unparsed_output', async () => {
  const { sessions } = setup({ modes: { cursor: 'hang' }, parseTimeoutMs: 500 });
  const s = await sessions.start({ agent: 'cursor' });
  const done = await waitFor(() => sessions.get(s.session_id), terminal);
  assert.equal(done.state, 'failed');
  assert.equal(done.error, 'unparsed_output');
});

test('claude: needs input, the code goes to the CLI stdin', async () => {
  const { store, sessions } = setup({ modes: { claude: 'input' } });
  const s = await sessions.start({ agent: 'claude', actor: 'op1' });
  const shown = await waitFor(() => sessions.get(s.session_id), (v) => v.state === 'awaiting_user');
  assert.equal(shown.needs_input, true);
  assert.throws(() => sessions.input(s.session_id, 'x', 'op2'), /forbidden/);
  const v = sessions.input(s.session_id, 'good-code', 'op1');
  assert.equal(v.state, 'verifying');
  const done = await waitFor(() => sessions.get(s.session_id), terminal);
  assert.equal(done.state, 'success');
  assert.equal((await store.list())[0].agent, 'claude');
  const c = setup();
  const cs = await c.sessions.start({ agent: 'cursor' });
  assert.throws(() => c.sessions.input(cs.session_id, 'x'), /input_not_needed/);
  await c.sessions.cancel(cs.session_id);
});

test('relogin replaces files of an existing slot and redelivers an assigned one', async () => {
  const delivered = [];
  const { store, sessions } = setup({ deliver: async (installationId, slots) => { delivered.push([installationId, slots[0].id]); return { ok: true }; } });
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
  const slot = await store.add({ agent: 'cursor', label: 'old', files: [{ path: '.config/cursor/auth.json', content_b64: b64({ accessToken: 'old' }) }] });
  await store.claim('cursor', 'inst_1', { host: '203.0.113.5' });
  await assert.rejects(sessions.start({ agent: 'codex', authId: slot.id }), /agent_mismatch/);
  const s = await sessions.start({ agent: 'cursor', authId: slot.id, actor: 'op1' });
  const done = await waitFor(() => sessions.get(s.session_id), terminal);
  assert.equal(done.state, 'success');
  assert.equal(done.auth_id, slot.id);
  assert.equal(done.delivery, 'delivered');
  assert.deepEqual(delivered, [['inst_1', slot.id]]);
  const bundle = await store.bundle(slot.id);
  assert.equal(bundle.status, 'assigned');
  assert.equal(bundle.installation_id, 'inst_1');
  assert.equal(JSON.parse(Buffer.from(bundle.files[0].content_b64, 'base64')).accessToken, 'fake');
  assert.equal((await store.list()).length, 1);
});

test('HTTP: same service auth as other /v1/pools, routes and error codes', async () => {
  const { store, sessions } = setup({ modes: { cursor: 'hang' } });
  const ctx = { pools: {}, agentAuth: store, loginSessions: sessions, config: { portalServiceToken: 'svc-token' } };
  const server = http.createServer(async (req, res) => {
    if (!(await handlePools(req, res, new URL(req.url, 'http://x'), ctx))) { res.statusCode = 404; res.end(); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const call = async (method, url, body, token = 'svc-token') => {
    const r = await fetch(baseUrl + url, { method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, json: await r.json() };
  };
  try {
    assert.equal((await call('POST', '/v1/pools/auths/login', { agent: 'cursor' }, 'wrong')).status, 401);
    assert.equal((await call('POST', '/v1/pools/auths/login', { agent: 'nope' })).status, 400);
    const started = await call('POST', '/v1/pools/auths/login', { agent: 'cursor', label: 'x', actor: 'op1' });
    assert.equal(started.status, 201);
    const sid = started.json.session_id;
    assert.equal((await call('POST', '/v1/pools/auths/login', { agent: 'cursor', actor: 'op2' })).status, 409);
    const got = await call('GET', '/v1/pools/auths/login/' + sid + '?actor=op1');
    assert.equal(got.status, 200);
    assert.equal(got.json.session_id, sid);
    assert.equal((await call('POST', '/v1/pools/auths/login/' + sid + '/input', { code: 'a' })).status, 409);
    assert.equal((await call('GET', '/v1/pools/auths/login/login_missing')).status, 404);
    const cancelled = await call('POST', '/v1/pools/auths/login/' + sid + '/cancel', { actor: 'op1' });
    assert.equal(cancelled.json.state, 'cancelled');
  } finally {
    server.close();
    await sessions.shutdown();
  }
});

test('HTTP: cancel only by the initiator when actor is passed', async () => {
  const { store, sessions } = setup({ modes: { cursor: 'hang' } });
  const ctx = { pools: {}, agentAuth: store, loginSessions: sessions, config: { portalServiceToken: 'svc-token' } };
  const server = http.createServer(async (req, res) => {
    if (!(await handlePools(req, res, new URL(req.url, 'http://x'), ctx))) { res.statusCode = 404; res.end(); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const call = async (method, url, body) => {
    const r = await fetch(baseUrl + url, { method, headers: { authorization: 'Bearer svc-token', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, json: await r.json() };
  };
  try {
    const started = await call('POST', '/v1/pools/auths/login', { agent: 'cursor', label: 'x', actor: 'op1' });
    assert.equal(started.status, 201);
    const sid = started.json.session_id;
    const foreign = await call('POST', '/v1/pools/auths/login/' + sid + '/cancel', { actor: 'op2' });
    assert.equal(foreign.status, 403);
    assert.equal(foreign.json.error, 'forbidden');
    assert.ok(!terminal(sessions.get(sid, 'op1')));
    const own = await call('POST', '/v1/pools/auths/login/' + sid + '/cancel', { actor: 'op1' });
    assert.equal(own.status, 200);
    assert.equal(own.json.state, 'cancelled');
  } finally {
    server.close();
    await sessions.shutdown();
  }
});
