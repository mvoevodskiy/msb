import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createPortalDesk } from '../portal-desk.mjs';
import { migratePortal } from '../portal-schema.mjs';

function world() {
  const db = new DatabaseSync(':memory:');
  migratePortal(db);
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ status: 'confirmed', provision: { status: 'creating' } }) });
  const desk = createPortalDesk({ db, config: { portalJobsUrl: 'http://portal.test', portalServiceToken: 's', sitePublicUrl: 'https://aide.win' }, fetchImpl });
  return { db, desk };
}
const count = (db, table) => Number(db.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n);

test('e2e order is purged with its person, request and journal; a real order is refused', async () => {
  const { db, desk } = world();
  const e2e = await desk.openSiteOrder({ kind: 'payment', tariffId: 'max', name: 'E2E run', email: 'e2e+r1@example.com', offerAccepted: true, privacyAccepted: true });
  const real = await desk.openSiteOrder({ kind: 'payment', tariffId: 'max', name: 'Анна', email: 'anna@example.test', offerAccepted: true, privacyAccepted: true });
  assert.throws(() => desk.purgeTestInstallation({ installationId: real.installationId }), (err) => err.code === 'NOT_TEST_DATA');
  const done = desk.purgeTestInstallation({ installationId: e2e.installationId });
  assert.equal(done.purged, true);
  assert.equal(done.customer, true);
  assert.equal(done.requests, 1);
  assert.equal(count(db, 'portal_installations'), 1);
  assert.equal(count(db, 'portal_customers'), 1);
  assert.equal(count(db, 'portal_payment_requests'), 1);
  assert.throws(() => desk.purgeTestInstallation({ installationId: e2e.installationId }), (err) => err.code === 'UNKNOWN_INSTALLATION');
});

test('an invite with a TEST note is purged, other invites are not', () => {
  const { db, desk } = world();
  const smoke = desk.createInvite({ tariffId: 'full', note: 'TEST smoke', actor: 'op' });
  const live = desk.createInvite({ tariffId: 'full', note: 'Иван', actor: 'op' });
  assert.throws(() => desk.purgeTestInstallation({ installationId: live.installationId }), (err) => err.code === 'NOT_TEST_DATA');
  assert.equal(desk.purgeTestInstallation({ installationId: smoke.installationId }).invites, 1);
  assert.equal(count(db, 'portal_invites'), 1);
  assert.equal(count(db, 'portal_customers'), 1);
});
