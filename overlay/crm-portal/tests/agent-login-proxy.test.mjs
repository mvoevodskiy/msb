import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createApplication } from '../../../../telegram-bot-crm/crm/server/app.mjs';
import { startFakeTelegram } from '../../../../telegram-bot-crm/crm/tests/helpers/fake-telegram.mjs';

// CRM-прокси входа агента на сервере: /api/portal/auths/login* → Портал /v1/pools/auths/login*.
const portalModule = fileURLToPath(new URL('../register.mjs', import.meta.url));
const password = 'Portal-test-password!';
const SECRET_URL = 'https://cursor.com/loginDeepControl?challenge=SECRETCHALLENGE';
const SECRET_CODE = 'WXYZ-1234';

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'clientdesk-login-'));
  const telegram = await startFakeTelegram();
  const calls = [];
  let reply = null;
  const portal = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
    const url = new URL(req.url, 'http://127.0.0.1');
    calls.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body, auth: req.headers.authorization });
    if (url.pathname === '/v1/jobs/notices') { res.writeHead(200).end('{"notices":[]}'); return; }
    if (url.pathname === '/v1/install/installations') { res.writeHead(200).end('{"installations":[]}'); return; }
    const [status, out] = reply ? reply(req.method, url.pathname, body) : [404, { error: 'not_found' }];
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(out));
  });
  portal.listen(0, '127.0.0.1');
  await once(portal, 'listening');
  const env = {
    ...process.env, NODE_ENV: 'test', PUBLIC_URL: 'http://127.0.0.1:3000', DATA_DIR: path.join(dir, 'data'),
    BOT_TOKEN: '123456:test_only', TELEGRAM_API_BASE: telegram.baseUrl, ADMIN_EMAIL: 'admin@example.test',
    ADMIN_NAME: 'Администратор', ADMIN_PASSWORD: password, DEMO_MODE: '0', CRM_EXTENSIONS: portalModule,
    PORTAL_JOBS_URL: 'http://127.0.0.1:' + portal.address().port, PORTAL_SERVICE_TOKEN: 'portal-test-token',
  };
  const service = await createApplication({ env });
  const appServer = service.app.listen(0, '127.0.0.1');
  await once(appServer, 'listening');
  const base = 'http://127.0.0.1:' + appServer.address().port;
  t.after(async () => {
    const closed = once(appServer, 'close');
    appServer.close();
    await closed;
    await service.stop();
    await telegram.close();
    portal.close();
    await rm(dir, { recursive: true, force: true });
  });
  async function loginAs(email, pass) {
    const login = await fetch(base + '/api/auth/login', {
      method: 'POST', headers: { Origin: env.PUBLIC_URL, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: pass }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const { csrfToken, user } = await login.json();
    const call = (method, url, body) => fetch(base + url, {
      method, headers: { Origin: env.PUBLIC_URL, Cookie: cookie, 'X-CSRF-Token': csrfToken, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { call, user };
  }
  const admin = await loginAs('admin@example.test', password);
  const opPassword = 'Operator-password-2026!';
  const created = await admin.call('POST', '/api/staff', { email: 'operator@example.test', name: 'Оператор', role: 'operator', password: opPassword });
  assert.equal(created.status, 201);
  const operator = await loginAs('operator@example.test', opPassword);
  const loginCalls = () => calls.filter((c) => c.path.startsWith('/v1/pools/auths/login'));
  return { admin, operator, base, loginCalls, setReply: (fn) => { reply = fn; } };
}

test('login proxy: operator and admin start a login, actor comes from the CRM user, client actor is ignored', async (t) => {
  const w = await fixture(t);
  w.setReply(() => [201, { session_id: 'login_abc1', state: 'starting', agent: 'cursor', url: null, code: null }]);
  const started = await w.operator.call('POST', '/api/portal/auths/login', { agent: 'cursor', label: 'Мой cursor', actor: 'crm:someone-else' });
  assert.equal(started.status, 201);
  assert.equal(started.headers.get('cache-control'), 'no-store');
  assert.equal((await started.json()).session_id, 'login_abc1');
  assert.deepEqual(w.loginCalls()[0].body, { agent: 'cursor', label: 'Мой cursor', actor: 'crm:' + w.operator.user.id });
  assert.equal(w.loginCalls()[0].auth, 'Bearer portal-test-token');

  const relogin = await w.admin.call('POST', '/api/portal/auths/login', { agent: 'codex', authId: 'auth_abcd', actor: 'x' });
  assert.equal(relogin.status, 201);
  assert.deepEqual(w.loginCalls()[1].body, { agent: 'codex', actor: 'crm:' + w.admin.user.id, authId: 'auth_abcd' });

  assert.ok([401, 403].includes((await fetch(w.base + '/api/portal/auths/login', { method: 'POST' })).status));
});

test('login proxy: status, input, cancel and list pass the actor; errors keep status and code; url and code are not logged', async (t) => {
  const w = await fixture(t);
  const logged = [];
  const orig = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  for (const k of Object.keys(orig)) console[k] = (...args) => { logged.push(args.map(String).join(' ')); };
  t.after(() => Object.assign(console, orig));

  w.setReply((method, p) => p === '/v1/pools/auths/login/login_abc1'
    ? [200, { session_id: 'login_abc1', state: 'awaiting_user', url: SECRET_URL, code: SECRET_CODE }]
    : [200, { sessions: [] }]);
  const one = await w.operator.call('GET', '/api/portal/auths/login/login_abc1?actor=crm:other');
  assert.equal(one.status, 200);
  assert.equal((await one.json()).url, SECRET_URL);
  assert.deepEqual(w.loginCalls().at(-1).query, { actor: 'crm:' + w.operator.user.id });

  await w.operator.call('GET', '/api/portal/auths/login');
  assert.equal(w.loginCalls().at(-1).path, '/v1/pools/auths/login');
  assert.deepEqual(w.loginCalls().at(-1).query, { actor: 'crm:' + w.operator.user.id });

  w.setReply(() => [200, { session_id: 'login_abc1', state: 'verifying' }]);
  assert.equal((await w.operator.call('POST', '/api/portal/auths/login/login_abc1/input', { code: 'INPUT-SECRET', actor: 'crm:other' })).status, 200);
  assert.deepEqual(w.loginCalls().at(-1), { ...w.loginCalls().at(-1), path: '/v1/pools/auths/login/login_abc1/input', body: { code: 'INPUT-SECRET', actor: 'crm:' + w.operator.user.id } });
  assert.equal((await w.operator.call('POST', '/api/portal/auths/login/login_abc1/cancel', { actor: 'crm:other' })).status, 200);
  assert.deepEqual(w.loginCalls().at(-1).body, { actor: 'crm:' + w.operator.user.id });

  for (const [status, code] of [[409, 'login_agent_busy'], [429, 'login_limit'], [503, 'cli_missing'], [403, 'forbidden'], [400, 'bad_agent']]) {
    w.setReply(() => [status, { error: code }]);
    const res = await w.admin.call('POST', '/api/portal/auths/login', { agent: 'cursor' });
    assert.equal(res.status, status);
    assert.deepEqual(await res.json(), { error: code, code });
  }
  w.setReply(() => [404, { error: 'not_found' }]);
  assert.equal((await w.admin.call('GET', '/api/portal/auths/login/login_none')).status, 404);
  const before = w.loginCalls().length;
  assert.equal((await w.admin.call('GET', '/api/portal/auths/login/..%2Fetc')).status, 404);
  assert.equal(w.loginCalls().length, before);

  Object.assign(console, orig);
  const text = logged.join('\n');
  for (const secret of ['SECRETCHALLENGE', SECRET_CODE, 'INPUT-SECRET']) assert.equal(text.includes(secret), false, secret);
});
