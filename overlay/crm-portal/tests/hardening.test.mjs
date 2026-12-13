import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createPortalDesk, isCardKey } from '../portal-desk.mjs';
import { migratePortal } from '../portal-schema.mjs';

function desk(routes = {}) {
  const db = new DatabaseSync(':memory:');
  migratePortal(db);
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const key = (init.method || 'GET') + ' ' + new URL(url).pathname;
    calls.push({ key, body: init.body ? JSON.parse(init.body) : null });
    const hit = routes[key];
    const [status, body] = typeof hit === 'function' ? hit(calls.at(-1).body) : hit || [404, { error: 'not_found' }];
    return { ok: status < 400, status, json: async () => body };
  };
  return { db, calls, desk: createPortalDesk({ db, config: { portalJobsUrl: 'http://portal.test', portalServiceToken: 'svc' }, fetchImpl }) };
}

test('card fields are matched by key segments, not substrings', () => {
  for (const key of ['card', 'pan', 'cvv', 'cvc', 'card_number', 'cardNumber', 'CardNumber', 'CVV', 'номер карты']) assert.equal(isCardKey(key), true, key);
  for (const key of ['company', 'expand', 'panel', 'discard', 'name', 'номер телефона']) assert.equal(isCardKey(key), false, key);
});

test('a repeat order keeps the name the customer already has', async () => {
  const w = desk();
  const order = (name) => w.desk.openSiteOrder({
    kind: 'payment', tariffId: 'full', name, contact: 'anna@example.test', currency: 'EUR', amount: 70,
    offerAccepted: true, privacyAccepted: true, subscriptionAccepted: true,
  }, true);
  await order('Анна');
  await order('Кто-то другой');
  const rows = w.db.prepare('SELECT name FROM portal_customers').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, 'Анна');
});

test('staff confirms an external payment and the Portal starts the install branch', async () => {
  const w = desk({
    'POST /v1/payments/external-confirm': (body) => [200, { status: 'confirmed', provision: { status: 'awaiting_server', missing: ['server'] }, echo: body }],
  });
  w.db.prepare("INSERT INTO portal_customers(id, name, created_at) VALUES (1, 'A', 'now')").run();
  w.db.prepare("INSERT INTO portal_installations(id, customer_id, tariff_id, status, created_at) VALUES ('site_0123456789abcdef', 1, 'full', 'awaiting_payment', 'now')").run();
  const result = await w.desk.confirmExternalOrder({ installationId: 'site_0123456789abcdef', actor: 'op' });
  assert.equal(result.status, 'awaiting_server');
  assert.deepEqual(w.calls[0].body, { installation_id: 'site_0123456789abcdef', tariff_id: 'full' });
  assert.equal(w.db.prepare("SELECT status FROM portal_installations WHERE id='site_0123456789abcdef'").get().status, 'awaiting_server');
  await assert.rejects(() => w.desk.confirmExternalOrder({ installationId: 'site_ffffffffffffffff' }), (err) => err.status === 404);
});
