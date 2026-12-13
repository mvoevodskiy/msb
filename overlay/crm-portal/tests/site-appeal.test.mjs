import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createPortalDesk } from '../portal-desk.mjs';
import { migratePortal } from '../portal-schema.mjs';

test('a refund appeal keeps the full text accepted by the form in the CRM request', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  migratePortal(db);
  const desk = createPortalDesk({ db, config: {} });
  const note = 'Запросить возврат\n' + 'я'.repeat(1999) + '.';
  const appeal = { kind: 'appeal', name: 'Тест', contact: 'test@example.test', note };
  const { requestId } = await desk.openSiteOrder(appeal);
  const { body } = db.prepare('SELECT body FROM portal_payment_requests WHERE id=?').get(requestId);
  assert.ok(body.endsWith('Комментарий: ' + note));

  await assert.rejects(desk.openSiteOrder({ ...appeal, note: 'я'.repeat(4001) }), { code: 'NOTE_TOO_LONG' });
  await assert.rejects(desk.openSiteOrder({ ...appeal, contact: '@test' }), { code: 'BAD_EMAIL' });
  const again = await desk.openSiteOrder({ kind: 'appeal', name: 'Тест', email: 'test@example.test', note: 'Повтор' });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM portal_customers').get().n, 1);
  const person = db.prepare('SELECT email FROM portal_customers').get();
  assert.equal(person.email, 'test@example.test');
  const same = db.prepare('SELECT customer_id FROM portal_installations WHERE id=?').get(again.installationId);
  const first = db.prepare('SELECT customer_id FROM portal_installations LIMIT 1').get();
  assert.equal(same.customer_id, first.customer_id);
  const listed = await desk.list();
  assert.equal(listed.customers[0].email, 'test@example.test');
});
