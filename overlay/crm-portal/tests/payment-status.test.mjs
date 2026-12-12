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
