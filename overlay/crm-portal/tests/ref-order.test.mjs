import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { cleanRef, createPortalDesk } from '../portal-desk.mjs';
import { migratePortal } from '../portal-schema.mjs';

const CODE = 'r-' + 'abcdefghijklmnopqrstuvwxyz'.slice(0, 26);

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

const pay = { 'POST /v1/payments/tbank/init': [200, { paymentUrl: 'https://pay.example/x', sandbox: true }] };
const order = (extra = {}) => ({
  kind: 'payment', tariffId: 'max', name: 'Анна', email: 'anna@example.test', offerAccepted: true, privacyAccepted: true, ...extra,
});

test('the code format is strict and case is folded', () => {
  assert.equal(cleanRef(CODE.toUpperCase()), CODE);
  for (const bad of ['', 'tag:' + CODE, CODE + 'a', 'r-short', null, undefined, 12]) assert.equal(cleanRef(bad), '');
});

test('a site order keeps the ref code on the card and sends it to the Portal with the payment', async () => {
  const w = desk(pay);
  const created = await w.desk.openSiteOrder(order({ ref: CODE }));
  const init = w.calls.find((call) => call.key === 'POST /v1/payments/tbank/init').body;
  assert.equal(init.reserve_ref, CODE);
  assert.equal(w.db.prepare('SELECT reserve_ref FROM portal_installations WHERE id=?').get(created.installationId).reserve_ref, CODE);
  const request = w.db.prepare('SELECT body FROM portal_payment_requests').get().body;
  assert.match(request, /Код брони сервера: r-abcd…/);
  assert.equal(request.includes(CODE), false);
});

test('junk, a missing code or a non-payment order leaves the reservation out', async () => {
  const w = desk(pay);
  await w.desk.openSiteOrder(order({ ref: 'tag:vip' }));
  await w.desk.openSiteOrder(order());
  await w.desk.openSiteOrder({ kind: 'appeal', name: 'Анна', email: 'anna@example.test', note: 'отмена', ref: CODE });
  const inits = w.calls.filter((call) => call.key === 'POST /v1/payments/tbank/init');
  assert.equal(inits.length, 2);
  for (const init of inits) assert.equal('reserve_ref' in init.body, false);
  assert.deepEqual(w.db.prepare('SELECT DISTINCT reserve_ref FROM portal_installations').all().map((row) => row.reserve_ref), ['']);
});

test('an external order passes the code and the customer e-mail to the Portal when staff confirms it', async () => {
  const w = desk({ 'POST /v1/payments/external-confirm': [200, { status: 'confirmed', provision: { status: 'creating', missing: [] } }] });
  const created = await w.desk.openSiteOrder(order({ currency: 'EUR', amount: 250, ref: CODE, subscriptionAccepted: false }), true);
  await w.desk.confirmExternalOrder({ installationId: created.installationId, actor: 'op' });
  assert.deepEqual(w.calls[0].body, { installation_id: created.installationId, tariff_id: 'max', reserve_ref: CODE, contact: 'anna@example.test' });
});

