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

async function portalMock() {
  const subs = new Map();
  const jobs = [];
  const grants = [];
  const actions = [];
  const server = http.createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer portal-test-token') {
      res.writeHead(401).end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/v1/jobs') {
      const job = { id: `job_${jobs.length + 1}`, type: body.type, card_payment: false };
      jobs.push(body);
      if (body.type === 'tariff_activate') {
        subs.set(body.installation_id, { tariff_id: body.payload.tariff_id, period_end: body.payload.period_end, version: null });
        job.status = 'done';
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ job }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/install/installations') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ installations: [] }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/install/actions') {
      actions.push({ action: body.action, confirm: body.confirm === true, botToken: body.botToken || '' });
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        intentId: 'intent_1',
        installation: { id: body.installationId || 'srv_new', status: 'queued' },
      }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/jobs/grants') {
      grants.push(body);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        status: 'waiting', tariffId: '', periodEnd: '',
      }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/payments/tbank/init') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        paymentUrl: 'https://pay.example/sandbox', sandbox: true, paymentId: '1', orderId: 'p1',
      }));
      return;
    }
    const match = url.pathname.match(/^\/v1\/jobs\/installations\/([^/]+)$/);
    if (req.method === 'GET' && match) {
      const sub = subs.get(decodeURIComponent(match[1])) || { tariff_id: null, period_end: null, version: null };
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(sub));
      return;
    }
    res.writeHead(404).end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    server,
    jobs,
    grants,
    actions,
    url: `http://127.0.0.1:${server.address().port}`,
  };
}

async function fixture(t, patch = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'clientdesk-portal-'));
  const telegram = await startFakeTelegram();
  const portal = await portalMock();
  const env = {
    ...process.env, NODE_ENV: 'test', PUBLIC_URL: 'http://127.0.0.1:3000', DATA_DIR: path.join(dir, 'data'),
    BOT_TOKEN: '123456:test_only', TELEGRAM_API_BASE: telegram.baseUrl, ADMIN_EMAIL: 'admin@example.test',
    ADMIN_NAME: 'Администратор', ADMIN_PASSWORD: password, DEMO_MODE: '0',
    CRM_EXTENSIONS: portalModule,
    PORTAL_JOBS_URL: portal.url, PORTAL_SERVICE_TOKEN: 'portal-test-token',
    ...patch,
  };
  const service = await createApplication({ env });
  const appServer = service.app.listen(0, '127.0.0.1');
  await once(appServer, 'listening');
  const base = `http://127.0.0.1:${appServer.address().port}`;
  t.after(async () => {
    service.app.close?.();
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
  const login = await fetch(base + '/api/auth/login', {
    method: 'POST',
    headers: { Origin: env.PUBLIC_URL, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.test', password }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const { csrfToken } = await login.json();
  const bootstrap = await fetch(base + '/api/bootstrap', { headers: { Origin: env.PUBLIC_URL, Cookie: cookie } });
  assert.deepEqual((await bootstrap.json()).extensions, env.CRM_EXTENSIONS ? ['portal'] : []);
  const call = (urlPath, options = {}) => fetch(base + urlPath, {
    ...options,
    headers: {
      Origin: env.PUBLIC_URL,
      'Content-Type': 'application/json',
      Cookie: cookie,
      'X-CSRF-Token': csrfToken,
      ...(options.headers || {}),
    },
  });
  return { call, portal };
}

test('a manual tariff uses the same job and does not store a card', async (t) => {
  const { call, portal } = await fixture(t);
  const refused = await call('/api/portal/installations', { method: 'POST', body: JSON.stringify({ name: 'Анна', tariffId: 'full', pan: '4111' }) });
  assert.equal(refused.status, 400);
  const opened = await call('/api/portal/installations', { method: 'POST', body: JSON.stringify({ name: 'Анна' }) });
  assert.equal(opened.status, 201);
  const created = await opened.json();
  assert.equal(created.tariffId, '');
  assert.equal(created.cardPayment, false);
  assert.equal(portal.jobs.length, 0);
  const tariff = await call(`/api/portal/installations/${created.installationId}/tariff`, {
    method: 'POST', body: JSON.stringify({ tariffId: 'full', term: 'month', pay: false }),
  });
  assert.equal(tariff.status, 200);
  assert.equal((await tariff.json()).status, 'waiting');
  assert.equal(portal.grants[0].tariff_id, 'full');
  assert.equal(portal.grants[0].pay, false);
  const desk = await (await call('/api/portal')).json();
  assert.equal(desk.installations[0].tariffId, 'full');
  assert.equal(desk.journal[0].cardPayment, 0);
  const payment = await call('/api/portal/payment-requests', { method: 'POST', body: JSON.stringify({ name: 'Борис', text: 'Нет российской карты' }) });
  assert.equal(payment.status, 201);
  const after = await (await call('/api/portal')).json();
  assert.equal(after.installations.length, 1);
  assert.equal(after.paymentRequests.length, 1);
  const link = await call(`/api/portal/installations/${created.installationId}/payment`, { method: 'POST', body: JSON.stringify({ tariffId: 'full' }) });
  assert.equal(link.status, 200);
  assert.equal((await link.json()).sandbox, true);
  const still = await (await call('/api/portal')).json();
  assert.equal(still.installations[0].tariffId, 'full');
  const token = '123456:AAAAAAAAAAAAAAAAAAAA';
  const changed = await call(`/api/portal/installations/${created.installationId}/actions`, { method: 'POST', body: JSON.stringify({ type: 'change_token', botToken: token }) });
  assert.equal(changed.status, 200);
  const hidden = JSON.stringify(await (await call('/api/portal')).json());
  assert.equal(hidden.includes(token), false);
  const unconfirmed = await call(`/api/portal/installations/${created.installationId}/actions`, { method: 'POST', body: JSON.stringify({ type: 'server_delete', confirm: false }) });
  assert.equal(unconfirmed.status, 400);
  const confirmed = await call(`/api/portal/installations/${created.installationId}/actions`, { method: 'POST', body: JSON.stringify({ type: 'server_delete', confirm: true }) });
  assert.equal(confirmed.status, 200);
  assert.equal(portal.jobs.filter((job) => job.type === 'server_delete').at(-1).confirm, true);
  assert.equal(portal.actions.at(-1).action, 'server_delete');
  assert.equal(portal.actions.at(-1).confirm, true);
});

test('a stock installation does not open the portal desk', async (t) => {
  const { call } = await fixture(t, { CRM_EXTENSIONS: '', PORTAL_JOBS_URL: '', PORTAL_SERVICE_TOKEN: '' });
  const response = await call('/api/portal');
  assert.equal(response.status, 404);
});
