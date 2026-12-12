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
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM portal_customers').get().n, 1);
});
