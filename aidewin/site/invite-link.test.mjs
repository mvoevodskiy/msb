import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createSite } from './server.mjs';

async function world(t) {
  const { DatabaseSync } = await import('node:sqlite');
  const { migratePortal } = await import('../../overlay/crm-portal/portal-schema.mjs');
  const { createPortalDesk } = await import('../../overlay/crm-portal/portal-desk.mjs');
  const db = new DatabaseSync(':memory:');
  migratePortal(db);
  const confirms = [];
  const desk = createPortalDesk({ db, config: { portalJobsUrl: 'http://localhost', portalServiceToken: 'x', sitePublicUrl: 'https://aide.win' },
    fetchImpl: async (url, init) => {
      confirms.push(JSON.parse(init.body));
      return { ok: true, status: 200, json: async () => ({ status: 'confirmed', provision: { status: 'awaiting_server', missing: ['server'] } }) };
    } });
  const seen = [];
  const crm = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    seen.push(req.url);
    try {
      let result;
      let match;
      if (req.url === '/api/site/invites/open') result = desk.openInvite(body);
      else if ((match = req.url.match(/^\/api\/site\/orders\/([^/]+)\/sync$/))) result = await desk.syncSiteOrder({ installationId: match[1] });
      else if ((match = req.url.match(/^\/api\/site\/orders\/([^/]+)\/contact$/))) result = await desk.submitInviteContact({ ...body, installationId: match[1] });
      else { res.writeHead(404).end('{}'); return; }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
    } catch (err) {
      res.writeHead(err.status || 500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: err.code || 'error' }));
    }
  });
  crm.listen(0, '127.0.0.1');
  await once(crm, 'listening');
  const { server } = createSite({ crmUrl: 'http://127.0.0.1:' + crm.address().port, crmToken: 't', orderLimit: { max: 5 } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); crm.close(); db.close(); });
  return { desk, seen, confirms, base: 'http://127.0.0.1:' + server.address().port };
}

test('an invite link redirects into the install page once and the second visit sees a neutral refusal', async (t) => {
  const { desk, base } = await world(t);
  const made = desk.createInvite({ tariffId: 'max' });
  const first = await fetch(base + made.path + '?lang=en', { redirect: 'manual' });
  assert.equal(first.status, 302);
  const next = new URL(first.headers.get('location'), base);
  assert.equal(next.pathname, '/install');
  assert.equal(next.searchParams.get('id'), made.installationId);
  assert.equal(next.searchParams.get('plan'), 'max');
  assert.equal(next.searchParams.get('lang'), 'en');
  assert.equal(first.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(first.headers.get('cache-control'), 'no-store');
  const second = await fetch(base + made.path);
  assert.equal(second.status, 404);
  const html = await second.text();
  assert.match(html, /Ссылка недействительна/);
  assert.equal(html.includes(made.installationId), false);
});

test('junk tokens never reach the CRM and every refusal is the same page', async (t) => {
  const { base, seen } = await world(t);
  const answers = [];
  for (const token of ['', 'short', 'x'.repeat(43), 'a'.repeat(44), '..%2F..']) {
    const response = await fetch(base + '/invite/' + token, { redirect: 'manual' });
    answers.push([response.status, (await response.text()).length]);
  }
  assert.equal(new Set(answers.map((item) => item[0])).size, 1);
  assert.equal(answers[0][0], 404);
  assert.deepEqual(seen, ['/api/site/invites/open']);
});

test('opening links is rate limited per address', async (t) => {
  const { base, seen } = await world(t);
  for (let i = 0; i < 8; i += 1) await fetch(base + '/invite/' + 'y'.repeat(43));
  assert.equal(seen.length, 5);
});

test('the install page carries the questionnaire form and the questionnaire starts the install', async (t) => {
  const { desk, base, confirms } = await world(t);
  const made = desk.createInvite({ tariffId: 'max', note: 'Иван' });
  const page = await (await fetch(base + '/install?plan=max&id=' + made.installationId)).text();
  assert.match(page, /id="invite-contact" hidden/);
  assert.match(page, /name="offer"/);
  assert.match(page, /name="privacy"/);
  const location = (await fetch(base + made.path, { redirect: 'manual' })).headers.get('location');
  assert.ok(location.includes(made.installationId));
  const post = (path, body) => fetch(base + '/api/orders/' + made.installationId + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
  assert.equal((await (await post('/sync')).json()).status, 'awaiting_contact');
  assert.equal((await post('/contact', { name: 'Анна', email: 'nope', offerAccepted: true, privacyAccepted: true })).status, 400);
  assert.equal((await post('/contact', { name: 'Анна', cardNumber: '4111' })).status, 400);
  const done = await post('/contact', { name: 'Анна', email: 'anna@example.test', telegram: '@anna', offerAccepted: true, privacyAccepted: true, ref: 'r-' + 'a'.repeat(26), tariffId: 'start' });
  assert.equal(done.status, 200);
  assert.equal((await done.json()).status, 'awaiting_server');
  assert.deepEqual(confirms[0], { installation_id: made.installationId, tariff_id: 'max', contact: 'anna@example.test' });
  assert.equal((await post('/contact', { name: 'Анна', email: 'anna@example.test', offerAccepted: true, privacyAccepted: true })).status, 410);
});

test('the invite link can carry a reserve code that reaches the Portal, not the browser', async (t) => {
  const { desk, base, confirms } = await world(t);
  const code = 'r-' + 'abcdefghijklmnopqrstuvwxyz'.slice(0, 26);
  const made = desk.createInvite({ tariffId: 'max', ref: code });
  const location = (await fetch(base + made.path, { redirect: 'manual' })).headers.get('location');
  assert.equal(location.includes(code), false);
  await fetch(base + '/api/orders/' + made.installationId + '/contact', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Анна', email: 'anna@example.test', offerAccepted: true, privacyAccepted: true }),
  });
  assert.equal(confirms[0].reserve_ref, code);
});

