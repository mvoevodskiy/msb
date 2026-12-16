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
import { keyCommand, keyFromScript, sshLogin } from '../portal-desk.mjs';

// Ключ Портала в CRM: /api/portal/access-script → Портал /v1/install/access-script (диалог «Сервер», «Свой сервер»).
const portalModule = fileURLToPath(new URL('../register.mjs', import.meta.url));
const password = 'Portal-test-password!';
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGbU3Rz4testkey msb-updates-hub';

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'clientdesk-key-'));
  const telegram = await startFakeTelegram();
  const calls = [];
  let reply = (user) => [200, { username: user, public_key: KEY, script: "bash <<'EOF'\nKEY='" + KEY + "'\nEOF" }];
  const portal = http.createServer(async (req, res) => {
    for await (const _ of req) { /* тело не нужно */ }
    const url = new URL(req.url, 'http://127.0.0.1');
    calls.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), auth: req.headers.authorization });
    if (url.pathname === '/v1/jobs/notices') { res.writeHead(200).end('{"notices":[]}'); return; }
    if (url.pathname === '/v1/install/installations') { res.writeHead(200).end('{"installations":[]}'); return; }
    if (url.pathname === '/v1/install/access-script') {
      const [status, out] = reply(url.searchParams.get('user'));
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(out));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"not_found"}');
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
    const { csrfToken } = await login.json();
    return (method, url, body) => fetch(base + url, {
      method, headers: { Origin: env.PUBLIC_URL, Cookie: cookie, 'X-CSRF-Token': csrfToken, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
  }
  const admin = await loginAs('admin@example.test', password);
  const opPassword = 'Operator-password-2026!';
  const created = await admin('POST', '/api/staff', { email: 'operator@example.test', name: 'Оператор', role: 'operator', password: opPassword });
  assert.equal(created.status, 201);
  const operator = await loginAs('operator@example.test', opPassword);
  const keyCalls = () => calls.filter((c) => c.path === '/v1/install/access-script');
  return { admin, operator, base, keyCalls, setReply: (fn) => { reply = fn; } };
}

test('access-script helpers: SSH user, key from an old script, one-line command', () => {
  assert.equal(sshLogin(''), 'root');
  assert.equal(sshLogin(' Root '), 'root');
  assert.equal(sshLogin('iia-admin'), 'iia-admin');
  assert.equal(sshLogin('a b'), '');
  assert.equal(sshLogin('x;rm -rf'), '');
  assert.equal(keyFromScript("bash <<'EOF'\nKEY='" + KEY + "'\numask 077\nEOF"), KEY);
  assert.equal(keyFromScript('no key here'), '');
  assert.equal(keyCommand(KEY), "mkdir -p ~/.ssh && chmod 700 ~/.ssh && echo '" + KEY + "' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys");
  assert.match(keyCommand("ssh-ed25519 AAA it's"), /echo 'ssh-ed25519 AAA it'\\''s' >>/);
});

test('access-script proxy: operator and admin get the Portal key and a command for the SSH user; no-store; service token', async (t) => {
  const w = await fixture(t);
  const res = await w.operator('GET', '/api/portal/access-script?user=iia-admin');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const body = await res.json();
  assert.equal(body.username, 'iia-admin');
  assert.equal(body.publicKey, KEY);
  assert.equal(body.command, keyCommand(KEY));
  assert.equal(body.sudo, true);
  assert.match(body.script, /KEY=/);
  assert.deepEqual(w.keyCalls()[0].query, { user: 'iia-admin' });
  assert.equal(w.keyCalls()[0].auth, 'Bearer portal-test-token');

  const root = await (await w.admin('GET', '/api/portal/access-script')).json();
  assert.equal(root.username, 'root');
  assert.equal(root.sudo, false);
  assert.equal(root.publicKey, KEY);
});

test('access-script proxy: anonymous is refused, bad user is 400 without a Portal call', async (t) => {
  const w = await fixture(t);
  const anon = await fetch(w.base + '/api/portal/access-script?user=root');
  assert.ok([401, 403].includes(anon.status));
  const bad = await w.operator('GET', '/api/portal/access-script?user=' + encodeURIComponent('a b;rm'));
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).code, 'bad_user');
  assert.equal(w.keyCalls().length, 0);
});

test('access-script proxy: old Portal without public_key → key from the script; no key at all → 503 no_key', async (t) => {
  const w = await fixture(t);
  w.setReply((user) => [200, { username: user, script: "bash <<'EOF'\nKEY='" + KEY + "'\nEOF" }]);
  const old = await (await w.operator('GET', '/api/portal/access-script?user=root')).json();
  assert.equal(old.publicKey, KEY);
  w.setReply((user) => [200, { username: user, public_key: '', script: '' }]);
  const none = await w.operator('GET', '/api/portal/access-script?user=root');
  assert.equal(none.status, 503);
  assert.equal((await none.json()).code, 'no_key');
  w.setReply(() => [401, { error: 'unauthorized' }]);
  const refused = await w.operator('GET', '/api/portal/access-script?user=root');
  assert.ok(refused.status >= 400);
});
