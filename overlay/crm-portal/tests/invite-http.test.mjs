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
const CODE = 'r-' + 'abcdefghijklmnopqrstuvwxyz'.slice(0, 26);

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'clientdesk-invite-'));
  const telegram = await startFakeTelegram();
  const confirms = [];
  const portal = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/v1/payments/external-confirm') {
      confirms.push(body);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'confirmed', provision: { status: 'awaiting_server', missing: ['server', 'bot'] } }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/jobs/notices') { res.writeHead(200).end('{"notices":[]}'); return; }
    if (req.method === 'GET' && url.pathname === '/v1/install/installations') { res.writeHead(200).end('{"installations":[]}'); return; }
    res.writeHead(404).end('{}');
  });
  portal.listen(0, '127.0.0.1');
  await once(portal, 'listening');
  const env = {
    ...process.env, NODE_ENV: 'test', PUBLIC_URL: 'http://127.0.0.1:3000', DATA_DIR: path.join(dir, 'data'),
    BOT_TOKEN: '123456:test_only', TELEGRAM_API_BASE: telegram.baseUrl, ADMIN_EMAIL: 'admin@example.test',
    ADMIN_NAME: 'Администратор', ADMIN_PASSWORD: password, DEMO_MODE: '0', CRM_EXTENSIONS: portalModule,
    CRM_BEARER_API_PREFIXES: '/api/site/', PORTAL_JOBS_URL: 'http://127.0.0.1:' + portal.address().port,
    PORTAL_SERVICE_TOKEN: 'portal-test-token', SITE_INTAKE_TOKEN: siteToken, SITE_PUBLIC_URL: 'https://aide.test',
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
  const login = await fetch(base + '/api/auth/login', {
    method: 'POST', headers: { Origin: env.PUBLIC_URL, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.test', password }),
  });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const { csrfToken } = await login.json();
  const staff = (method, url, body) => fetch(base + url, {
    method, headers: { Origin: env.PUBLIC_URL, Cookie: cookie, 'X-CSRF-Token': csrfToken, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const site = (url, body, token = siteToken) => fetch(base + url, {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body || {}),
  });
  return { staff, site, confirms, base };
}

test('staff creates a link, the site opens it once and the questionnaire starts the install', async (t) => {
  const { staff, site, confirms, base } = await fixture(t);
  assert.equal((await fetch(base + '/api/portal/invites', { method: 'POST' })).status, 403);
  assert.equal((await staff('POST', '/api/portal/invites', { tariffId: 'gold' })).status, 400);
  const created = await (await staff('POST', '/api/portal/invites', { tariffId: 'max', note: 'Иван', ref: CODE })).json();
  assert.match(created.url, /^https:\/\/aide\.test\/invite\/[A-Za-z0-9_-]{43}$/);
  const token = created.path.replace('/invite/', '');

  assert.equal((await site('/api/site/invites/open', { token }, 'wrong')).status, 401);
  assert.equal((await site('/api/site/invites/open', { token: 'x'.repeat(43) })).status, 404);
  const opened = await site('/api/site/invites/open', { token });
  assert.equal(opened.status, 200);
  assert.deepEqual(await opened.json(), { installationId: created.installationId, tariffId: 'max' });
  assert.equal((await site('/api/site/invites/open', { token })).status, 404);

  const state = await (await site('/api/site/orders/' + created.installationId + '/sync')).json();
  assert.equal(state.status, 'awaiting_contact');
  const bad = await site('/api/site/orders/' + created.installationId + '/contact', { name: 'Анна', email: 'nope', offerAccepted: true, privacyAccepted: true });
  assert.equal(bad.status, 400);
  const done = await site('/api/site/orders/' + created.installationId + '/contact', {
    name: 'Анна Петрова', email: 'anna@example.test', telegram: '@anna', offerAccepted: true, privacyAccepted: true,
  });
  assert.equal(done.status, 200);
  assert.equal((await done.json()).status, 'awaiting_server');
  assert.deepEqual(confirms, [{ installation_id: created.installationId, tariff_id: 'max', contact: 'anna@example.test', reserve_ref: CODE }]);
  assert.equal((await site('/api/site/orders/' + created.installationId + '/contact', { name: 'Анна', email: 'a@b.test', offerAccepted: true, privacyAccepted: true })).status, 410);

  const list = await (await staff('GET', '/api/portal/invites')).json();
  assert.equal(list.invites[0].state, 'completed');
  assert.equal(JSON.stringify(list).includes(token), false);
  const desk = await (await staff('GET', '/api/portal')).json();
  const card = desk.installations.find((item) => item.id === created.installationId);
  assert.equal(desk.customers.find((item) => item.id === card.customerId).name, 'Анна Петрова');
});

test('staff can revoke an unopened link', async (t) => {
  const { staff, site } = await fixture(t);
  const created = await (await staff('POST', '/api/portal/invites', { tariffId: 'full' })).json();
  const id = (await (await staff('GET', '/api/portal/invites')).json()).invites[0].id;
  assert.equal((await staff('POST', '/api/portal/invites/' + id + '/revoke')).status, 200);
  assert.equal((await site('/api/site/invites/open', { token: created.path.replace('/invite/', '') })).status, 404);
});

