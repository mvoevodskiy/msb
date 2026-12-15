import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createSite } from './server.mjs';

const CODE = 'r-abcdefghijklmnopqrstuvwxyz';
const GOOD = CODE.slice(0, 28);

async function world(t, options = {}) {
  const bodies = [];
  const crm = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    bodies.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString() || '{}') });
    res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({
      installationId: 'site_0123456789abcdef', requestId: 1, status: 'awaiting_payment', paymentUrl: 'https://pay.test/x', bank: 'sandbox',
    }));
  });
  crm.listen(0, '127.0.0.1');
  await once(crm, 'listening');
  const { server, content } = createSite({ crmUrl: 'http://127.0.0.1:' + crm.address().port, crmToken: 't', ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => Promise.all([server, crm].map((s) => new Promise((resolve) => s.close(resolve)))));
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = (body, cookie) => fetch(base + '/api/orders', {
    method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body),
  });
  return { bodies, post, base, content };
}

const rub = { kind: 'payment', tariffId: 'max', name: 'Анна', email: 'a@example.test', offerAccepted: true, privacyAccepted: true };

test('a valid ref becomes an HttpOnly one-day cookie and disappears from the address', async (t) => {
  const { base } = await world(t);
  assert.equal(GOOD.length, 28);
  const response = await fetch(base + '/?ref=' + GOOD.toUpperCase() + '&plan=max&lang=ru', { redirect: 'manual' });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), '/?plan=max&lang=ru');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const cookie = response.headers.get('set-cookie');
  assert.ok(cookie.startsWith('aide_ref=' + GOOD + ';'));
  for (const part of ['Max-Age=86400', 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Secure']) assert.ok(cookie.includes(part), part);
  const checkout = await fetch(base + '/checkout?ref=' + GOOD, { redirect: 'manual' });
  assert.equal(checkout.headers.get('location'), '/checkout');
});

test('a local run without TLS can drop Secure, the lifetime is configurable', async (t) => {
  const { base } = await world(t, { secureCookie: false, refMaxAge: 3600 });
  const cookie = (await fetch(base + '/?ref=' + GOOD, { redirect: 'manual' })).headers.get('set-cookie');
  assert.ok(cookie.includes('Max-Age=3600'));
  assert.equal(cookie.includes('Secure'), false);
});

test('invalid codes are dropped silently with the same answer and set no cookie', async (t) => {
  const { base } = await world(t);
  const good = await fetch(base + '/?ref=' + GOOD, { redirect: 'manual' });
  for (const bad of ['', 'tag:vip', 'r-short', GOOD + 'a', 'R-0000000000000000000000000000', '<script>']) {
    const response = await fetch(base + '/?ref=' + encodeURIComponent(bad), { redirect: 'manual' });
    assert.equal(response.status, good.status, bad);
    assert.equal(response.headers.get('location'), '/', bad);
    assert.equal(response.headers.get('set-cookie'), null, bad);
  }
  const asset = await fetch(base + '/style.css?ref=' + GOOD, { redirect: 'manual' });
  assert.equal(asset.status, 200);
});

test('a ruble order takes the code from the cookie only, a code in the body is ignored', async (t) => {
  const { post, bodies } = await world(t);
  assert.equal((await post({ ...rub, ref: GOOD })).status, 201);
  assert.equal('ref' in bodies[0].body, false);
  assert.equal((await post({ ...rub, ref: GOOD }, 'aide_ref=r-bad')).status, 201);
  assert.equal('ref' in bodies[1].body, false);
  assert.equal((await post({ ...rub, ref: 'r-' + 'z'.repeat(26) }, 'x=1; aide_ref=' + GOOD + '; y=2')).status, 201);
  assert.equal(bodies[2].url, '/api/site/orders');
  assert.equal(bodies[2].body.ref, GOOD);
  assert.equal((await post(rub, 'aide_ref=' + GOOD.toUpperCase())).status, 201);
  assert.equal(bodies[3].body.ref, GOOD);
});

test('an external order carries the cookie code too and ignores the body one', async (t) => {
  const { post, bodies, content } = await world(t);
  content.tariffs.alternative_payments.EUR = { enabled: true, reference_param: 'ref', max: { amount: 250, checkout_url: 'https://example.invalid/pay' } };
  const external = { kind: 'payment', currency: 'EUR', tariffId: 'max', name: 'Anna', contact: 'anna@example.test', offerAccepted: true, privacyAccepted: true };
  assert.equal((await post({ ...external, ref: GOOD })).status, 201);
  assert.equal(bodies[0].url, '/api/site/external-orders');
  assert.equal('ref' in bodies[0].body, false);
  assert.equal((await post(external, 'aide_ref=' + GOOD)).status, 201);
  assert.equal(bodies[1].body.ref, GOOD);
});

test('the site, the CRM desk and the reserve code fit together', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const { migratePortal } = await import('../../overlay/crm-portal/portal-schema.mjs');
  const { createPortalDesk } = await import('../../overlay/crm-portal/portal-desk.mjs');
  const db = new DatabaseSync(':memory:');
  migratePortal(db);
  const inits = [];
  const desk = createPortalDesk({ db, config: { portalJobsUrl: 'http://localhost', portalServiceToken: 'x' },
    fetchImpl: async (_url, init) => { inits.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({ paymentUrl: 'https://pay/x', sandbox: true }) }; } });
  const crm = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    res.writeHead(201).end(JSON.stringify(await desk.openSiteOrder(JSON.parse(Buffer.concat(chunks).toString()))));
  });
  crm.listen(0, '127.0.0.1');
  await once(crm, 'listening');
  const { server } = createSite({ crmUrl: 'http://127.0.0.1:' + crm.address().port, crmToken: 't' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); crm.close(); db.close(); });
  const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/orders', {
    method: 'POST', headers: { 'content-type': 'application/json', cookie: 'aide_ref=' + GOOD }, body: JSON.stringify(rub),
  });
  const created = await response.json();
  assert.equal(inits[0].reserve_ref, GOOD);
  assert.equal(db.prepare('SELECT reserve_ref FROM portal_installations WHERE id=?').get(created.installationId).reserve_ref, GOOD);
});

