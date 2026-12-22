import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createPortalDesk } from '../portal-desk.mjs';
import { migratePortal } from '../portal-schema.mjs';
import { displayStatus } from '../portal-status.mjs';

// Клиенты и установки: статусы, архив, перенос, сироты, «Закрыть без оплаты», «Проверить сервер», заметки.
function world({ installer = [], blockers = {}, serverCheck = null } = {}) {
  const db = new DatabaseSync(':memory:');
  migratePortal(db);
  const calls = [];
  const remote = new Map(installer.map((row) => [row.id, { ...row }]));
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname;
    const key = (init.method || 'GET') + ' ' + path;
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ key, body });
    const reply = (status, out) => ({ ok: status < 400, status, json: async () => out });
    if (key === 'GET /v1/install/installations') return reply(200, { installations: [...remote.values()] });
    if (key === 'GET /v1/jobs/notices') return reply(200, { notices: [], subscriptions: [] });
    if (key.startsWith('GET /v1/jobs/installations/')) return reply(200, { tariff_id: null, period_end: null });
    if (key === 'POST /v1/payments/tbank/unbind') return reply(200, { forgotten: true });
    if (key === 'POST /v1/install/actions') {
      const rec = remote.get(body.installationId);
      if (!rec) return reply(404, { error: 'not_found' });
      if (body.action === 'archive_check') return reply(200, { installation: rec, blockers: blockers[rec.id] || [] });
      if (body.action === 'archive') {
        if ((blockers[rec.id] || []).length) return reply(409, { error: 'archive_blocked', blockers: blockers[rec.id] });
        rec.archivedAt = 'now'; return reply(200, { installation: rec, archived: true });
      }
      if (body.action === 'unarchive') { rec.archivedAt = null; return reply(200, { installation: rec }); }
      if (body.action === 'server_check') {
        if (!serverCheck) return reply(502, { error: 'hoster_unreachable' });
        rec.status = serverCheck.status;
        return reply(200, { installation: rec, check: serverCheck });
      }
    }
    return reply(404, { error: 'not_found' });
  };
  const desk = createPortalDesk({ db, config: { portalJobsUrl: 'http://portal.test', portalServiceToken: 's' }, fetchImpl });
  return { db, calls, desk, remote };
}
const card = (db, id) => db.prepare('SELECT status, customer_id AS customerId, archived_at AS archivedAt, closed_reason AS closedReason FROM portal_installations WHERE id=?').get(id);
const kinds = (db) => db.prepare('SELECT job_type AS t FROM portal_journal ORDER BY id').all().map((r) => r.t);

test('deleted, refunded and no_auth from the Portal reach the card; list and card share one displayStatus', async () => {
  const w = world({ installer: [
    { id: 'srv_a', status: 'deleted' }, { id: 'site_b', status: 'refunded' }, { id: 'site_c', status: 'no_auth' },
  ] });
  const c = w.desk.openCustomer({ name: 'Анна', email: 'anna@example.test', actor: 'op' }).customerId;
  const ins = (id, status, periodEnd = '') => w.db.prepare("INSERT INTO portal_installations(id, customer_id, tariff_id, period_end, status, created_at) VALUES(?, ?, 'max', ?, ?, 'x')").run(id, c, periodEnd, status);
  ins('srv_a', 'delete_queued'); ins('site_b', 'active', '2099-01-01T00:00:00Z'); ins('site_c', 'active', '2099-01-01T00:00:00Z');
  const list = await w.desk.list();
  const by = Object.fromEntries(list.installations.map((row) => [row.id, row]));
  assert.equal(card(w.db, 'srv_a').status, 'deleted');
  assert.equal(card(w.db, 'site_b').status, 'refunded');
  assert.equal(card(w.db, 'site_c').status, 'no_auth');
  assert.deepEqual([by.srv_a.displayStatus, by.site_b.displayStatus, by.site_c.displayStatus], ['deleted', 'refunded', 'no_auth']);
  const one = await w.desk.getInstallation({ installationId: 'site_c' });
  assert.equal(one.installation.displayStatus, by.site_c.displayStatus);
  assert.equal(displayStatus({ status: 'active', periodEnd: '2000-01-01' }), 'expired');
});

test('creation paths reuse the client by email or explicit customerId instead of making duplicates', async () => {
  const w = world();
  const anna = w.desk.openCustomer({ name: 'Анна', email: 'Anna@Example.test', telegram: '@anna', actor: 'op' });
  assert.equal(w.desk.openCustomer({ name: 'Анна 2', email: 'anna@example.test' }).existing, true);
  const a = await w.desk.openInstallation({ email: 'anna@example.test', actor: 'op' });
  const b = await w.desk.openInstallation({ customerId: anna.customerId, actor: 'op' });
  const inv = w.desk.createInvite({ tariffId: 'max', customerId: anna.customerId, actor: 'op' });
  const inv2 = w.desk.createInvite({ tariffId: 'full', email: 'anna@example.test', actor: 'op' });
  const site = await w.desk.openSiteOrder({ kind: 'business', name: 'Анна', contact: 'anna@example.test', note: 'Отдел продаж, три бота', offerAccepted: true, privacyAccepted: true });
  for (const id of [a.installationId, b.installationId, inv.installationId, inv2.installationId, site.installationId]) {
    assert.equal(card(w.db, id).customerId, anna.customerId, id);
  }
  assert.equal(Number(w.db.prepare('SELECT COUNT(*) AS n FROM portal_customers').get().n), 1);
  await assert.rejects(() => w.desk.openInstallation({ customerId: 999 }), (err) => err.code === 'UNKNOWN_CUSTOMER');
  const list = await w.desk.listCustomers({ q: 'anna' });
  assert.equal(list.customers.length, 1);
  assert.equal(list.customers[0].installations.total, 5);
  assert.equal(list.customers[0].telegram, '@anna');
});

test('archive: preconditions are enforced with readable reasons, the card goes read-only, unarchive brings it back', async () => {
  const w = world({ installer: [{ id: 'srv_live', status: 'ready', ourServer: true }, { id: 'srv_gone', status: 'deleted' }],
    blockers: { srv_live: [{ code: 'server_alive', detail: 'vm1' }, { code: 'pool_held', detail: 'bots' }] } });
  const c = w.desk.openCustomer({ name: 'Борис', email: 'boris@example.test' }).customerId;
  const ins = (id, status, periodEnd = '') => w.db.prepare("INSERT INTO portal_installations(id, customer_id, tariff_id, period_end, status, created_at) VALUES(?, ?, 'max', ?, ?, 'x')").run(id, c, periodEnd, status);
  ins('srv_live', 'active', '2099-01-01T00:00:00Z'); ins('srv_gone', 'delete_queued');
  const check = await w.desk.archiveCheck({ installationId: 'srv_live' });
  assert.deepEqual(check.blockers.map((b) => b.code).sort(), ['paid_period', 'pool_held', 'server_alive', 'status_live']);
  assert.match(check.blockers.find((b) => b.code === 'paid_period').message, /Оплачено до 01\.01\.2099/);
  await assert.rejects(() => w.desk.archiveInstallation({ installationId: 'srv_gone', reason: '' }), (err) => err.code === 'BAD_REASON');
  await assert.rejects(() => w.desk.archiveInstallation({ installationId: 'srv_live', reason: 'ушёл', actor: 'op' }),
    (err) => err.status === 409 && err.code === 'ARCHIVE_BLOCKED' && err.blockers.length === 4 && /Сначала удалите сервер/.test(err.message));
  await assert.rejects(() => w.desk.archiveCustomer({ customerId: c, reason: 'ушёл', actor: 'op' }), (err) => err.code === 'CUSTOMER_HAS_LIVE');
  const done = await w.desk.archiveInstallation({ installationId: 'srv_gone', reason: 'сервер удалён', actor: 'op' });
  assert.ok(done.archivedAt);
  assert.equal(w.remote.get('srv_gone').archivedAt, 'now');
  assert.ok(w.calls.some((call) => call.key === 'POST /v1/payments/tbank/unbind'));
  assert.equal((await w.desk.list()).installations.some((row) => row.id === 'srv_gone'), false);
  assert.equal((await w.desk.list({ archived: true })).installations.some((row) => row.id === 'srv_gone'), true);
  await assert.rejects(() => w.desk.act({ installationId: 'srv_gone', type: 'bot_install' }), (err) => err.code === 'ARCHIVED_READONLY');
  assert.equal((await w.desk.unarchiveInstallation({ installationId: 'srv_gone', actor: 'op' })).archivedAt, null);
  assert.deepEqual(kinds(w.db).filter((k) => /archiv/.test(k)), ['archived', 'unarchived']);
});

test('a client is archived together with its finished installations; an archived client blocks new work until the admin returns it', async () => {
  const w = world();
  const c = w.desk.openCustomer({ name: 'Вера', email: 'vera@example.test' }).customerId;
  const lead = await w.desk.openSiteOrder({ kind: 'business', name: 'Вера', contact: 'vera@example.test', note: 'Нужна интеграция с CRM', offerAccepted: true, privacyAccepted: true });
  await assert.rejects(() => w.desk.archiveCustomer({ customerId: c, reason: 'не дозвонились' }), (err) => err.blockers?.[0]?.code === 'close_first');
  assert.throws(() => w.desk.closeInstallation({ installationId: lead.installationId, reason: '' }), (err) => err.code === 'BAD_REASON');
  w.desk.closeInstallation({ installationId: lead.installationId, reason: 'не дозвонились', actor: 'op' });
  assert.deepEqual([card(w.db, lead.installationId).status, card(w.db, lead.installationId).closedReason], ['closed', 'не дозвонились']);
  assert.throws(() => w.desk.closeInstallation({ installationId: lead.installationId, reason: 'x' }), (err) => err.code === 'CLOSE_NOT_ALLOWED');
  const out = await w.desk.archiveCustomer({ customerId: c, reason: 'не дозвонились', actor: 'op' });
  assert.deepEqual(out.installations, [lead.installationId]);
  assert.equal((await w.desk.listCustomers({})).customers.length, 0);
  assert.equal((await w.desk.listCustomers({ archived: '1' })).customers[0].stage, 'archived');
  await assert.rejects(() => w.desk.openInstallation({ customerId: c }), (err) => err.code === 'CUSTOMER_ARCHIVED');
  assert.throws(() => w.desk.updateCustomer({ customerId: c, patch: { name: 'X' } }), (err) => err.code === 'ARCHIVED_READONLY');
  w.desk.updateCustomer({ customerId: c, patch: { note: 'перезвонить весной' } });
  await assert.rejects(() => w.desk.unarchiveInstallation({ installationId: lead.installationId }), (err) => err.code === 'CUSTOMER_ARCHIVED');
  // Новый заказ с сайта от того же человека возвращает клиента из архива сам.
  const again = await w.desk.openSiteOrder({ kind: 'payment', tariffId: 'max', name: 'Вера', email: 'vera@example.test', offerAccepted: true, privacyAccepted: true });
  assert.equal(card(w.db, again.installationId).customerId, c);
  assert.equal(w.desk.unarchiveCustomer({ customerId: c, actor: 'admin' }).already, true);
});

test('move, attach an orphan, server check and notes', async () => {
  const w = world({ installer: [{ id: 'srv_orphan', status: 'ready' }], serverCheck: { exists: false, state: 'missing', checkedAt: 't', status: 'server_gone' } });
  const a = w.desk.openCustomer({ name: 'А', email: 'a@example.test' }).customerId;
  const b = w.desk.openCustomer({ name: 'Б', email: 'b@example.test' }).customerId;
  const orphans = (await w.desk.listCustomers({})).orphans;
  assert.deepEqual(orphans.map((row) => row.id), ['srv_orphan']);
  await w.desk.attachInstallation({ installationId: 'srv_orphan', customerId: a, actor: 'op' });
  await assert.rejects(() => w.desk.attachInstallation({ installationId: 'srv_orphan', customerId: b }), (err) => err.code === 'ALREADY_LINKED');
  const moved = w.desk.moveInstallation({ installationId: 'srv_orphan', customerId: b, actor: 'admin' });
  assert.deepEqual([moved.previousCustomerId, moved.customerId], [a, b]);
  const checked = await w.desk.checkServer({ installationId: 'srv_orphan', actor: 'op' });
  assert.deepEqual([checked.exists, checked.status, checked.displayStatus], [false, 'server_gone', 'server_gone']);
  const note = w.desk.addNote({ customerId: b, body: 'звонил', actor: 'op' });
  assert.throws(() => w.desk.deleteNote({ id: note.id, actor: 'other' }), (err) => err.status === 403);
  w.desk.deleteNote({ id: note.id, actor: 'op' });
  const detail = await w.desk.getCustomer({ customerId: b });
  assert.equal(detail.installations[0].id, 'srv_orphan');
  assert.equal(detail.notes.length, 0);
  assert.ok(detail.journal.items.some((row) => row.jobType === 'customer_changed' && row.detail.from === a));
  assert.ok(detail.journal.items.some((row) => row.jobType === 'server_check' && row.detail.exists === false));
  const page = w.desk.journalPage({ customerId: b, limit: 1 });
  assert.equal(page.items.length, 1);
  assert.ok(page.nextBefore);
});

test('server check: hoster failure leaves the status alone and says so in Russian', async () => {
  const w = world({ installer: [{ id: 'srv_x', status: 'ready' }] });
  const c = w.desk.openCustomer({ name: 'Г' }).customerId;
  w.db.prepare("INSERT INTO portal_installations(id, customer_id, status, created_at) VALUES('srv_x', ?, 'active', 'x')").run(c);
  await assert.rejects(() => w.desk.checkServer({ installationId: 'srv_x' }), (err) => err.code === 'HOSTER_UNREACHABLE' && /Хостер не ответил/.test(err.message));
  assert.equal(card(w.db, 'srv_x').status, 'active');
});

test('self-hosted srv_ card follows installer status and returns SSH check details', async () => {
  const w = world({
    installer: [{ id: 'srv_own', status: 'ready', host: '192.168.33.204', botInstalled: true, hasHoster: false }],
    serverCheck: {
      mode: 'ssh', exists: true, reachable: true, state: 'bot_active', checkedAt: 't3', status: 'ready',
      ssh: { reachable: true, user: 'msb-admin', hostname: 'msb-aov', sudo: true, msbInstalled: true, botUnit: 'msb-bot@default', botState: 'active', botActive: true, botVersion: '0.3.1', error: null },
    },
  });
  const c = w.desk.openCustomer({ name: 'Свой' }).customerId;
  w.db.prepare("INSERT INTO portal_installations(id, customer_id, status, created_at) VALUES('srv_own', ?, 'creating', 'x')").run(c);
  const listed = await w.desk.list({});
  const item = listed.installations.find((row) => row.id === 'srv_own');
  assert.equal(item.status, 'ready');
  assert.equal(item.displayStatus, 'ready');
  const checked = await w.desk.checkServer({ installationId: 'srv_own', actor: 'op' });
  assert.equal(checked.mode, 'ssh');
  assert.equal(checked.reachable, true);
  assert.equal(checked.ssh.botActive, true);
});

test('chat uses exact Telegram identity, prefers ID and never guesses between customers', async () => {
  const { db, desk, remote } = world();
  db.exec(`CREATE TABLE clients(id INTEGER, telegram_id TEXT, username TEXT);
    CREATE TABLE deleted_clients(client_id INTEGER);
    INSERT INTO clients VALUES (7,'12345','Example'),(8,'98765','');`);
  const add = telegram => desk.openCustomer({ name: 'Example', telegram, actor: 'op' }).customerId;
  add('@example2');
  assert.equal((await desk.chatCustomer(7)).customer, null);
  const first = add('https://t.me/example');
  assert.equal((await desk.chatCustomer(7)).customer.id, first);
  add('@EXAMPLE');
  assert.equal((await desk.chatCustomer(7)).ambiguous, true);
  const customerId = add('12345');
  const { installationId } = await desk.openInstallation({ customerId });
  await desk.openInstallation({ customerId: first });
  remote.set(installationId, { id: installationId, host: 'node.test', status: 'active' });
  const result = await desk.chatCustomer(7);
  assert.equal(result.customer.id, customerId);
  assert.deepEqual(result.installations.map(i => [i.id, i.host]), [[installationId, 'node.test']]);
  assert.equal((await desk.chatCustomer(8)).customer, null);
  db.exec('INSERT INTO deleted_clients VALUES (7)');
  assert.equal((await desk.chatCustomer(7)).customer, null);
});
