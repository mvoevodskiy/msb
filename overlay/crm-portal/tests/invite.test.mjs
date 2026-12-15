import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { bindPortal, createPortalDesk } from '../portal-desk.mjs';
import { migratePortal } from '../portal-schema.mjs';

let clock = Date.parse('2026-12-20T10:00:00.000Z');
bindPortal({ now: () => new Date(clock).toISOString() });
const hours = (n) => { clock += n * 3600000; };
const CODE = 'r-' + 'abcdefghijklmnopqrstuvwxyz'.slice(0, 26);
const form = (extra = {}) => ({ name: 'Анна Петрова', email: 'anna@example.test', telegram: '@anna', offerAccepted: true, privacyAccepted: true, ...extra });

function world(confirm = [200, { status: 'confirmed', provision: { status: 'awaiting_server', missing: ['server'] } }], inviteDays) {
  const db = new DatabaseSync(':memory:');
  migratePortal(db);
  const calls = [];
  let answer = confirm;
  const fetchImpl = async (url, init = {}) => {
    const key = (init.method || 'GET') + ' ' + new URL(url).pathname;
    calls.push({ key, body: init.body ? JSON.parse(init.body) : null });
    const [status, body] = answer;
    return { ok: status < 400, status, json: async () => body };
  };
  const desk = createPortalDesk({ db, config: { portalJobsUrl: 'http://portal.test', portalServiceToken: 's', sitePublicUrl: 'https://aide.win' }, fetchImpl, inviteDays });
  return { db, calls, desk, answer: (value) => { answer = value; } };
}
const tokenOf = (made) => made.path.replace('/invite/', '');

test('creating a link makes an empty person with the proposed tariff and shows the token once', () => {
  const w = world();
  const made = w.desk.createInvite({ tariffId: 'max', note: 'Иван из чата', actor: 'op' });
  assert.match(made.path, /^\/invite\/[A-Za-z0-9_-]{43}$/);
  assert.equal(made.url, 'https://aide.win' + made.path);
  assert.equal(made.expiresAt, '2026-01-03T10:00:00.000Z'.replace('2026-01-03', '2027-01-03'));
  const customer = w.db.prepare('SELECT c.name, c.email, i.status, i.tariff_id AS tariff FROM portal_installations i JOIN portal_customers c ON c.id=i.customer_id WHERE i.id=?').get(made.installationId);
  assert.deepEqual({ ...customer }, { name: 'Приглашение: Иван из чата', email: '', status: 'invited', tariff: 'max' });
  const stored = JSON.stringify(w.db.prepare('SELECT * FROM portal_invites').all());
  assert.equal(stored.includes(tokenOf(made)), false);
  assert.deepEqual(w.desk.listInvites().map((row) => row.state), ['open']);
  assert.equal('token' in w.desk.listInvites()[0], false);
});

test('only known tariffs, a valid reserve code and a sane lifetime are accepted', () => {
  const w = world();
  assert.throws(() => w.desk.createInvite({ tariffId: 'gold' }), (err) => err.code === 'UNKNOWN_TARIFF');
  assert.throws(() => w.desk.createInvite({ tariffId: 'max', ref: 'tag:vip' }), (err) => err.code === 'BAD_REF');
  assert.throws(() => w.desk.createInvite({ tariffId: 'max', days: 0 }), (err) => err.code === 'BAD_DAYS');
  assert.throws(() => w.desk.createInvite({ tariffId: 'max', days: 400 }), (err) => err.code === 'BAD_DAYS');
  assert.throws(() => w.desk.createInvite({ tariffId: 'max', pan: '4111' }), (err) => err.code === 'CARD_REFUSED');
  const short = w.desk.createInvite({ tariffId: 'full', days: 2 });
  assert.equal(Date.parse(short.expiresAt) - clock, 2 * 86400000);
  const configured = world(undefined, 5).desk.createInvite({ tariffId: 'full' });
  assert.equal(Date.parse(configured.expiresAt) - clock, 5 * 86400000);
});

test('the default lifetime is 14 days', () => {
  const made = world().desk.createInvite({ tariffId: 'start' });
  assert.equal(Date.parse(made.expiresAt) - clock, 14 * 86400000);
});

test('a link opens once, every refusal looks the same', () => {
  const w = world();
  const made = w.desk.createInvite({ tariffId: 'max' });
  const token = tokenOf(made);
  const refused = (value) => assert.throws(() => w.desk.openInvite({ token: value }), (err) => err.status === 404 && err.code === 'INVITE_INVALID');
  refused('');
  refused('short');
  refused('A'.repeat(43));
  const opened = w.desk.openInvite({ token });
  assert.deepEqual({ ...opened }, { installationId: made.installationId, tariffId: 'max' });
  refused(token);
  assert.equal(w.desk.listInvites()[0].state, 'filling');
});

test('an unopened link dies after its lifetime and a revoked one never opens', () => {
  const w = world();
  const late = w.desk.createInvite({ tariffId: 'max', days: 14 });
  const revoked = w.desk.createInvite({ tariffId: 'max' });
  w.desk.revokeInvite({ id: w.desk.listInvites().find((row) => row.installationId === revoked.installationId).id, actor: 'op' });
  assert.throws(() => w.desk.openInvite({ token: tokenOf(revoked) }), (err) => err.code === 'INVITE_INVALID');
  assert.equal(w.db.prepare('SELECT status FROM portal_installations WHERE id=?').get(revoked.installationId).status, 'revoked');
  hours(14 * 24 + 1);
  assert.throws(() => w.desk.openInvite({ token: tokenOf(late) }), (err) => err.code === 'INVITE_INVALID');
  assert.deepEqual(w.desk.listInvites().map((row) => row.state), ['revoked', 'expired']);
});

test('after opening there are 48 hours for the questionnaire, then a new link is needed', async () => {
  const w = world();
  const made = w.desk.createInvite({ tariffId: 'max' });
  w.desk.openInvite({ token: tokenOf(made) });
  hours(47);
  assert.equal((await w.desk.syncSiteOrder({ installationId: made.installationId })).status, 'awaiting_contact');
  hours(2);
  assert.equal((await w.desk.syncSiteOrder({ installationId: made.installationId })).status, 'invite_expired');
  await assert.rejects(() => w.desk.submitInviteContact({ installationId: made.installationId, ...form() }), (err) => err.status === 410);
  assert.equal(w.calls.length, 0);
  assert.equal(w.desk.listInvites()[0].state, 'form_expired');
});

test('the questionnaire fills the person, confirms the external payment and carries the reserve code', async () => {
  const w = world();
  const made = w.desk.createInvite({ tariffId: 'max', note: 'Иван', ref: CODE.toUpperCase() });
  assert.equal(made.reserved, true);
  w.desk.openInvite({ token: tokenOf(made) });
  assert.equal((await w.desk.syncSiteOrder({ installationId: made.installationId })).tariffId, 'max');
  const done = await w.desk.submitInviteContact({ installationId: made.installationId, ...form() });
  assert.equal(done.status, 'awaiting_server');
  assert.deepEqual(done.missing, ['server']);
  assert.deepEqual(w.calls.map((call) => call.key), ['POST /v1/payments/external-confirm']);
  assert.deepEqual(w.calls[0].body, { installation_id: made.installationId, tariff_id: 'max', contact: 'anna@example.test', reserve_ref: CODE });
  const person = w.db.prepare('SELECT c.name, c.email, i.status FROM portal_installations i JOIN portal_customers c ON c.id=i.customer_id WHERE i.id=?').get(made.installationId);
  assert.deepEqual({ ...person }, { name: 'Анна Петрова', email: 'anna@example.test', status: 'awaiting_server' });
  const request = w.db.prepare('SELECT body FROM portal_payment_requests').get().body;
  assert.match(request, /@anna/);
  assert.equal(request.includes(CODE), false);
  assert.equal(w.desk.listInvites()[0].state, 'completed');
  await assert.rejects(() => w.desk.submitInviteContact({ installationId: made.installationId, ...form() }), (err) => err.status === 410);
  assert.throws(() => w.desk.revokeInvite({ id: 1 }), (err) => err.code === 'INVITE_COMPLETED');
});

test('the questionnaire rejects bad input without spending the link, and needs an opened link', async () => {
  const w = world();
  const made = w.desk.createInvite({ tariffId: 'full' });
  await assert.rejects(() => w.desk.submitInviteContact({ installationId: made.installationId, ...form() }), (err) => err.status === 410);
  w.desk.openInvite({ token: tokenOf(made) });
  for (const [bad, code] of [[{ name: '' }, 'BAD_NAME'], [{ email: 'nope' }, 'BAD_EMAIL'], [{ telegram: 'a\nb' }, 'BAD_TELEGRAM'],
    [{ privacyAccepted: false }, 'CONSENT_REQUIRED'], [{ offerAccepted: undefined }, 'CONSENT_REQUIRED'], [{ cardNumber: '4111' }, 'CARD_REFUSED']]) {
    await assert.rejects(() => w.desk.submitInviteContact({ installationId: made.installationId, ...form(bad) }), (err) => err.code === code, code);
  }
  assert.equal(w.calls.length, 0);
  assert.equal(w.desk.listInvites()[0].state, 'filling');
  await assert.rejects(() => w.desk.submitInviteContact({ installationId: 'site_0000000000000000', ...form() }), (err) => err.status === 410);
});

test('a Portal failure keeps the questionnaire retryable', async () => {
  const w = world([503, { error: 'jobs_off' }]);
  const made = w.desk.createInvite({ tariffId: 'full' });
  w.desk.openInvite({ token: tokenOf(made) });
  await assert.rejects(() => w.desk.submitInviteContact({ installationId: made.installationId, ...form() }));
  assert.equal(w.desk.listInvites()[0].state, 'filling');
  w.answer([200, { status: 'confirmed', provision: { status: 'awaiting_server', missing: ['server'] } }]);
  assert.equal((await w.desk.submitInviteContact({ installationId: made.installationId, ...form() })).status, 'awaiting_server');
});

test('a person whose e-mail is already known gets the new card and the empty one is removed', async () => {
  const w = world();
  w.db.prepare("INSERT INTO portal_customers(id, name, email, created_at) VALUES (900, 'Анна', 'anna@example.test', 'x')").run();
  const made = w.desk.createInvite({ tariffId: 'full' });
  w.desk.openInvite({ token: tokenOf(made) });
  await w.desk.submitInviteContact({ installationId: made.installationId, ...form({ name: 'Другое имя' }) });
  assert.equal(w.db.prepare('SELECT customer_id AS c FROM portal_installations WHERE id=?').get(made.installationId).c, 900);
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM portal_customers').get().n, 1);
  assert.equal(w.db.prepare('SELECT name FROM portal_customers WHERE id=900').get().name, 'Анна');
});

