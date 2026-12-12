import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createPortalDesk } from '../portal-desk.mjs';
import { migratePortal } from '../portal-schema.mjs';

test('a recorded refund survives customer and operator sync, including a separately active tariff', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  migratePortal(db);
  let subscription = null;
  const desk = createPortalDesk({
    db,
    config: { portalJobsUrl: 'https://portal.example.test', portalServiceToken: 'fixture' },
    fetchImpl: async url => {
      const { pathname } = new URL(url);
      if (pathname === '/v1/payments/tbank/init') return Response.json({ paymentUrl: 'https://pay.example.test/order' });
      if (pathname === '/v1/payments/tbank/sync') return Response.json({ status: 'refunded', subscription });
      assert.ok(pathname.startsWith('/v1/jobs/installations/'));
      return Response.json(subscription ?? { tariff_id: null, period_end: null });
    },
  });
  const { installationId } = await desk.openSiteOrder({
    kind: 'payment', name: 'Test', contact: 'customer@example.test', tariffId: 'full',
    offerAccepted: true, privacyAccepted: true,
  });
  db.prepare("UPDATE portal_installations SET status='paid' WHERE id=?").run(installationId);
  const card = () => db.prepare('SELECT status FROM portal_installations WHERE id=?').get(installationId).status;

  const operator = { installationId, actor: 'Test operator' };
  assert.equal((await desk.syncSiteOrder({ installationId })).status, 'refunded');
  await desk.syncPayment(operator);
  assert.equal(card(), 'refunded');

  subscription = { tariff_id: 'max', period_end: '2027-01-31' };
  await desk.syncPayment(operator);
  assert.equal(card(), 'active');
  const customer = await desk.syncSiteOrder({ installationId });
  assert.equal(customer.status, 'refunded');
  assert.equal(customer.automation, false);
  assert.equal(card(), 'active');
});

test('the list keeps a refunded card intact and uses the current tariff for later notifications', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  migratePortal(db);
  let bulk = true, available = true, reads = 0;
  let subscription = null;
  let notice = { tariff_id: 'start', period_end: '2026-12-31' };
  let id;
  const desk = createPortalDesk({
    db, config: { portalJobsUrl: 'https://portal.example.test', portalServiceToken: 'fixture' },
    fetchImpl: async input => {
      const url = new URL(input);
      if (url.pathname === '/v1/jobs/notices') {
        const notices = [{ kind: 'subscription', installation_id: id, ...notice }];
        const snapshot = bulk && url.searchParams.get('subscriptions') === '1'
          ? { subscriptions: subscription ? [{ installation_id: id, ...subscription }] : [] }
          : {};
        return Response.json({ notices, ...snapshot });
      }
      if (url.pathname === '/v1/install/installations') return Response.json({ installations: [] });
      if (url.pathname === '/v1/payments/tbank/sync') return Response.json({ status: 'refunded', subscription });
      assert.equal(url.pathname, '/v1/jobs/installations/' + id);
      reads++;
      if (!available) throw new Error('offline');
      return Response.json(subscription ?? { tariff_id: null, period_end: null });
    },
  });
  id = (await desk.openInstallation({ name: 'Customer', actor: 'operator' })).installationId;
  await desk.syncPayment({ installationId: id, actor: 'operator' });
  reads = 0;
  const card = () => db.prepare('SELECT tariff_id, period_end FROM portal_installations WHERE id=?').get(id);
  const list = async () => (await desk.list()).installations.find(row => row.id === id);
  assert.equal((await list()).tariffId, '');
  assert.equal(card().period_end, '');
  assert.equal(reads, 0);

  subscription = { tariff_id: 'max', period_end: '2027-03-01' };
  assert.equal((await list()).tariffId, 'max');
  assert.equal(card().period_end, '2027-03-01');
  assert.equal((await list()).tariffId, 'max');
  assert.equal(reads, 0);

  bulk = false;
  notice = { tariff_id: 'full', period_end: '2027-04-01' };
  available = false;
  assert.equal((await list()).tariffId, 'max');
  assert.equal(card().tariff_id, 'max');
  available = true;
  subscription = notice;
  assert.equal((await list()).tariffId, 'full');
  assert.equal((await list()).tariffId, 'full');
  assert.equal(reads, 2);
});
