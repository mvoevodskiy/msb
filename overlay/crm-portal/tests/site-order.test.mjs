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

const portalModule = fileURLToPath(new URL('../register.mjs', import.meta.url));

const password = 'Portal-test-password!';
const siteToken = 'site-intake-test-token';

async function portalMock() {
  let confirmed = false;
  let provision = null;
  const calls = [];
  const inits = [];
  const server = http.createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer portal-test-token') {
      res.writeHead(401).end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    const url = new URL(req.url, 'http://127.0.0.1');
    calls.push(url.pathname);
    if (req.method === 'POST' && url.pathname === '/v1/payments/tbank/init') {
      inits.push(body);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        paymentUrl: 'https://pay.example/sandbox', sandbox: true, paymentId: '1', orderId: 'p1',
      }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/payments/tbank/sync') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(confirmed
        ? { status: 'confirmed', subscription: { tariff_id: body.tariff_id || 'full', period_end: '2026-12-31' }, ...(provision ? { provision } : {}) }
        : { status: 'pending', subscription: { tariff_id: null, period_end: null } }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/payments/host-token') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'creating', error: '', missing: ['bot'] }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/payments/host-offer') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ publicKey: 'ssh-ed25519 TEST', command: 'bash' }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/payments/host-address') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'creating', error: '', missing: ['bot'] }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/payments/bot-token') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'awaiting_admin', error: '', missing: [] }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/jobs/notices') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ notices: [] }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/install/installations') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ installations: [] }));
      return;
    }
    res.writeHead(404).end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    server,
    calls,
    inits,
    confirm() { confirmed = true; },
    setProvision(value) { provision = value; },
    url: `http://127.0.0.1:${server.address().port}`,
  };
}

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'clientdesk-site-'));
  const telegram = await startFakeTelegram();
  const portal = await portalMock();
  const env = {
    ...process.env, NODE_ENV: 'test', PUBLIC_URL: 'http://127.0.0.1:3000', DATA_DIR: path.join(dir, 'data'),
    BOT_TOKEN: '123456:test_only', TELEGRAM_API_BASE: telegram.baseUrl, ADMIN_EMAIL: 'admin@example.test',
    ADMIN_NAME: 'Администратор', ADMIN_PASSWORD: password, DEMO_MODE: '0',
    CRM_EXTENSIONS: portalModule,
    CRM_BEARER_API_PREFIXES: '/api/site/',
    PORTAL_JOBS_URL: portal.url, PORTAL_SERVICE_TOKEN: 'portal-test-token',
    SITE_INTAKE_TOKEN: siteToken, SITE_PUBLIC_URL: 'http://127.0.0.1:8080',
  };
  const service = await createApplication({ env });
  const appServer = service.app.listen(0, '127.0.0.1');
  await once(appServer, 'listening');
  const base = `http://127.0.0.1:${appServer.address().port}`;
  t.after(async () => {
    const closed = once(appServer, 'close');
    appServer.close();
    await closed;
    await service.stop();
    await telegram.close();
    const portalClosed = once(portal.server, 'close');
    portal.server.close();
    await portalClosed;
    await rm(dir, { recursive: true, force: true });
  });
  const order = (body, token = siteToken) => fetch(base + '/api/site/orders', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const login = await fetch(base + '/api/auth/login', {
    method: 'POST',
    headers: { Origin: env.PUBLIC_URL, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.test', password }),
  });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const { csrfToken } = await login.json();
  const desk = () => fetch(base + '/api/portal', {
    headers: { Origin: env.PUBLIC_URL, Cookie: cookie, 'X-CSRF-Token': csrfToken },
  }).then((response) => response.json());
  return { order, desk, portal, base };
}

test('a site payment creates a CRM request before the bank confirms', async (t) => {
  const { order, desk, portal, base } = await fixture(t);
  const refused = await order({ name: 'Анна', contact: 'anna@example.test', tariffId: 'full', offerAccepted: true, privacyAccepted: true, pan: '4111' });
  assert.equal(refused.status, 400);
  const handleOnly = await order({ name: 'Анна', contact: '@anna', tariffId: 'full', offerAccepted: true, privacyAccepted: true });
  assert.equal(handleOnly.status, 400);
  const missing = await order({ name: 'Анна', contact: 'anna@example.test', tariffId: 'full' });
  assert.equal(missing.status, 400);
  const noSub = await order({
    name: 'Анна', contact: 'anna@example.test', tariffId: 'full', offerAccepted: true, privacyAccepted: true,
    subscriptionAccepted: false,
  });
  assert.equal(noSub.status, 201);
  assert.equal(portal.inits[0].recurrent, false);
  assert.equal(portal.inits[0].defer, true);
  const opened = await order({
    name: 'Анна', email: 'anna@example.test', telegram: '@anna', tariffId: 'full',
    offerAccepted: true, privacyAccepted: true, subscriptionAccepted: true,
  });
  assert.equal(opened.status, 201);
  const created = await opened.json();
  assert.equal(created.status, 'awaiting_payment');
  assert.equal(created.bank, 'sandbox');
  assert.equal(created.paymentUrl, 'https://pay.example/sandbox');
  assert.equal(portal.inits[1].recurrent, true);
  assert.equal(portal.inits[1].contact, 'anna@example.test');
  assert.equal(portal.calls.includes('/v1/jobs'), false);
  const listed = await desk();
  assert.equal(listed.paymentRequests.length, 2);
  assert.ok(listed.paymentRequests.some((item) => item.body.includes('anna@example.test') && item.body.includes('@anna')));
  assert.equal(listed.installations[0].status, 'awaiting_payment');
  assert.match(listed.paymentRequests[0].body, /full/);
  const pending = await fetch(base + `/api/site/orders/${created.installationId}/sync`, {
    method: 'POST', headers: { authorization: `Bearer ${siteToken}` },
  });
  assert.equal((await pending.json()).status, 'awaiting_payment');
  portal.confirm();
  const paid = await fetch(base + `/api/site/orders/${created.installationId}/sync`, {
    method: 'POST', headers: { authorization: `Bearer ${siteToken}` },
  });
  const after = await paid.json();
  assert.equal(after.status, 'paid');
  assert.equal(after.automation, true);
  const visible = await desk();
  assert.equal(visible.installations[0].status, 'paid');
  assert.equal(visible.installations[0].tariffId, 'full');
});

test('a confirmed order shows the install branch and does not put secrets on the staff card', async (t) => {
  const { order, desk, portal, base } = await fixture(t);
  portal.setProvision({ status: 'awaiting_server', error: '', missing: ['server', 'bot'] });
  const opened = await order({
    name: 'Анна', contact: 'anna@example.test', tariffId: 'full',
    offerAccepted: true, privacyAccepted: true, subscriptionAccepted: true,
  });
  const created = await opened.json();
  portal.confirm();
  const synced = await fetch(base + `/api/site/orders/${created.installationId}/sync`, {
    method: 'POST', headers: { authorization: `Bearer ${siteToken}` },
  });
  const after = await synced.json();
  assert.equal(after.status, 'awaiting_server');
  assert.deepEqual(after.missing, ['server', 'bot']);
  assert.equal((await desk()).installations[0].status, 'awaiting_server');
  const secret = 'na-secret-key';
  const bot = '123456:abcdefghijklmnopqrstuvwxyz';
  const headers = { authorization: `Bearer ${siteToken}`, 'content-type': 'application/json' };
  const post = (path, body) => fetch(base + `/api/site/orders/${created.installationId}/${path}`, {
    method: 'POST', headers, body: JSON.stringify(body),
  });
  assert.equal((await (await post('host-token', { token: secret })).json()).status, 'creating');
  assert.equal((await (await post('host-offer', {})).json()).publicKey, 'ssh-ed25519 TEST');
  assert.equal((await (await post('host-address', { host: '203.0.113.10' })).json()).status, 'creating');
  assert.equal((await (await post('bot-token', { token: bot })).json()).status, 'awaiting_admin');
  const card = await desk();
  const staff = JSON.stringify(card.paymentRequests) + JSON.stringify(card.journal.map((row) => row.jobId));
  assert.equal(staff.includes(secret), false);
  assert.equal(staff.includes(bot), false);
  assert.equal(card.journal.some((row) => row.jobType === 'host_token' && row.jobId === ''), true);
  assert.equal(card.journal.some((row) => row.jobType === 'bot_token' && row.jobId === ''), true);
});

test('a business note creates a lead and does not open the bank', async (t) => {
  const { order, desk, portal } = await fixture(t);
  const opened = await order({
    kind: 'business', name: 'Борис', contact: '@boris', note: 'Отдел продаж',
    offerAccepted: true, privacyAccepted: true,
  });
  assert.equal(opened.status, 201);
  const created = await opened.json();
  assert.equal(created.status, 'lead');
  assert.equal(created.paymentUrl, '');
  assert.equal(portal.calls.includes('/v1/payments/tbank/init'), false);
  const listed = await desk();
  assert.equal(listed.paymentRequests.length, 1);
  assert.match(listed.paymentRequests[0].body, /для бизнеса/);
});

test('a business request needs the description of the situation and tasks, up to 4000 characters', async (t) => {
  const { order, desk } = await fixture(t);
  const base = { kind: 'business', name: 'Олег', contact: 'oleg@example.test', offerAccepted: true, privacyAccepted: true };
  for (const note of [undefined, '', '   ']) {
    const refused = await order({ ...base, ...(note === undefined ? {} : { note }) });
    assert.equal(refused.status, 400);
    assert.equal((await refused.json()).code, 'NOTE_REQUIRED');
  }
  const tooLong = await order({ ...base, note: 'я'.repeat(4001) });
  assert.equal(tooLong.status, 400);
  assert.equal((await tooLong.json()).code, 'NOTE_TOO_LONG');
  assert.equal((await desk()).paymentRequests.length, 0);
  const description = ('Отдел продаж, нужна связка ботов. ').repeat(60).trim();
  assert.ok(description.length > 500 && description.length <= 4000);
  const opened = await order({ ...base, note: description });
  assert.equal(opened.status, 201);
  const listed = await desk();
  assert.equal(listed.paymentRequests.length, 1);
  assert.ok(listed.paymentRequests[0].body.includes('Описание текущей ситуации и задач: ' + description));
});

test('a refund appeal does not open the bank', async (t) => {
  const { order, desk, portal } = await fixture(t);
  const handle = await order({
    kind: 'appeal', name: 'Кира', contact: '@kira', note: 'Отменить подписку',
  });
  assert.equal(handle.status, 400);
  const opened = await order({
    kind: 'appeal', name: 'Кира', email: 'kira@example.test', note: 'Отменить подписку',
  });
  assert.equal(opened.status, 201);
  const created = await opened.json();
  assert.equal(created.status, 'lead');
  assert.equal(created.paymentUrl, '');
  assert.equal(portal.calls.includes('/v1/payments/tbank/init'), false);
  const listed = await desk();
  assert.match(listed.paymentRequests[0].body, /Отменить подписку/);
});
