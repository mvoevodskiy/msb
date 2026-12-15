import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createServer } from '../src/api/server.mjs';
import { loadConfig } from '../src/config.mjs';
import { createJobService } from '../src/jobs/service.mjs';
import { createGrants } from '../src/jobs/grants.mjs';
import { createPaymentLedger } from '../src/payments/ledger.mjs';
import { applyBankStatus } from '../src/payments/apply.mjs';
import { confirmExternal } from '../src/payments/http.mjs';
import { startPaidInstall } from '../src/payments/provision.mjs';
import { createTbank } from '../src/payments/tbank.mjs';
import { createContacts } from '../src/notify/contacts.mjs';
import { createPoolStore } from '../src/pools/inventory.mjs';
import { isRefCode, newRefCode, refReserveKey } from '../src/pools/ref.mjs';
import { createClientStore } from '../src/store/clients.mjs';
import { main as refLinkMain, refLink } from '../bin/ref-link.mjs';

function world(envPlatform = null) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'msb-ref-'));
  const alerts = [];
  return {
    root, alerts, config: { dataDir: root },
    clients: createClientStore(root), jobs: createJobService(root), grants: createGrants(root),
    ledger: createPaymentLedger(root), pools: createPoolStore(root, { envPlatform }), contacts: createContacts(root),
    alertOwner: async (key, text) => { alerts.push({ key, text }); },
  };
}

async function paid(box, id, ref) {
  await box.ledger.add({ order_id: 'ord-' + id, payment_id: 'pay-' + id, installation_id: id, tariff_id: 'max', amount: 1, status: 'pending', defer: true, ...(ref ? { ref } : {}) });
  await applyBankStatus({ ...box, notice: { OrderId: 'ord-' + id, PaymentId: 'pay-' + id, Status: 'CONFIRMED' } });
  return startPaidInstall({ ...box, row: await box.ledger.byOrder('ord-' + id) });
}

test('a ref code is 128 random bits in a fixed shape and nothing else passes for one', () => {
  const codes = new Set(Array.from({ length: 200 }, () => newRefCode()));
  assert.equal(codes.size, 200);
  for (const code of codes) assert.match(code, /^r-[a-z2-7]{26}$/);
  assert.equal(isRefCode('r-' + 'a'.repeat(26)), true);
  for (const bad of ['', 'r-short', 'R-' + 'a'.repeat(26), 'r-' + 'a'.repeat(27), 'tag:r-' + 'a'.repeat(26), 'r-' + '1'.repeat(26)]) assert.equal(isRefCode(bad), false);
  assert.equal(refReserveKey('R-' + 'a'.repeat(26)), 'tag:r-' + 'a'.repeat(26));
  assert.equal(refReserveKey('vip'), '');
});

test('the order that carries the code gets its reserved server, the second order with the same code does not', async () => {
  const box = world({ provider: 'netangels', token: 'na-token', mode: 'replace' });
  const code = newRefCode();
  const mine = await box.pools.addServer({ host: '203.0.113.10', reserved_for: 'tag:' + code });
  await box.pools.addServer({ host: '203.0.113.11' });
  await paid(box, 'site_first', code);
  const first = await box.clients.getInstallation('site_first');
  assert.equal(first.host, '203.0.113.10');
  assert.equal(first.pool_server_id, mine.id);
  assert.equal(first.reserve_ref, code);
  assert.equal(box.alerts.length, 0);
  // та же ссылка у второго покупателя: сервер уже занят, replace создаёт машину на площадке, владельцу уходит сообщение
  await paid(box, 'site_second', code);
  const second = await box.clients.getInstallation('site_second');
  assert.equal(second.host, null);
  assert.equal(second.platform_account_id, 'pool-platform');
  assert.equal(box.alerts.length, 1);
  assert.equal(box.alerts[0].key, 'ref-miss:' + code);
  assert.match(box.alerts[0].text, /site_second/);
  assert.match(box.alerts[0].text, /площадке/);
});

test('a code that finds nothing leaves the order waiting and tells the owner when there is no platform', async () => {
  const box = world(null);
  const code = newRefCode();
  const result = await paid(box, 'site_none', code);
  assert.equal(result.status, 'no_server');
  assert.equal(box.alerts.length, 1);
  assert.match(box.alerts[0].text, /свободных серверов нет/);
});

test('an order without a code or with a malformed one never reaches a reserved server and stays silent', async () => {
  const box = world(null);
  const code = newRefCode();
  await box.pools.addServer({ host: '203.0.113.20', reserved_for: 'tag:' + code });
  await paid(box, 'site_plain');
  await paid(box, 'site_junk', 'r-' + 'z'.repeat(5));
  assert.equal((await box.clients.getInstallation('site_plain')).status, 'no_server');
  assert.equal((await box.clients.getInstallation('site_junk')).reserve_ref, undefined);
  assert.equal(box.alerts.length, 0);
  assert.equal((await box.pools.list('servers'))[0].status, 'free');
});

test('the code is spent on a refund and the server returns to the pool without it, the other reservations stay', async () => {
  const box = world({ provider: 'netangels', token: 'na-token', mode: 'replace' });
  const code = newRefCode();
  await box.pools.addServer({ host: '203.0.113.30', reserved_for: 'tag:' + code });
  await box.pools.addServer({ host: '203.0.113.31', reserved_for: 'email:vip@example.test' });
  await paid(box, 'site_refund', code);
  await box.contacts.save({ installation_id: 'site_mail', email: 'vip@example.test' });
  await paid(box, 'site_mail');
  assert.equal((await box.pools.summary()).servers.held, 2);
  await applyBankStatus({ ...box, notice: { OrderId: 'ord-site_refund', PaymentId: 'pay-site_refund', Status: 'REFUNDED' } });
  await applyBankStatus({ ...box, notice: { OrderId: 'ord-site_mail', PaymentId: 'pay-site_mail', Status: 'REFUNDED' } });
  const rows = await box.pools.list('servers');
  const first = rows.find((row) => row.host === '203.0.113.30');
  const second = rows.find((row) => row.host === '203.0.113.31');
  assert.equal(first.status, 'free');
  assert.equal(first.reserved_for, undefined);
  assert.equal(second.reserved_for, 'email:vip@example.test');
  // освободившийся сервер без брони не уходит в общий поток по старому коду
  await paid(box, 'site_again', code);
  assert.equal((await box.clients.getInstallation('site_again')).host, null);
  assert.equal((await box.pools.list('servers')).find((row) => row.host === '203.0.113.30').status, 'free');
});

test('an external order carries the code and the contact e-mail to the Portal', async () => {
  const box = world(null);
  const code = newRefCode();
  await box.pools.addServer({ host: '203.0.113.40', reserved_for: 'tag:' + code });
  await box.pools.addServer({ host: '203.0.113.41', reserved_for: 'email:guest@example.test' });
  const id = 'site_aaaa000000000001';
  const result = await confirmExternal(box, { installation_id: id, tariff_id: 'max', reserve_ref: code, contact: 'guest@example.test' });
  assert.equal(result.status, 'confirmed');
  const rec = await box.clients.getInstallation(id);
  assert.equal(rec.reserve_ref, code);
  assert.equal(rec.host, '203.0.113.40');
  assert.equal((await box.contacts.get(id)).email, 'guest@example.test');
  assert.equal((await box.ledger.forInstallation(id))[0].ref, code);
});

test('the bank Init keeps the code on the ledger row and ignores junk', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'msb-ref-init-'));
  const config = loadConfig({ MSB_UPDATES_DATA: root, PORTAL_SERVICE_TOKEN: 'fixture' });
  const paymentLedger = createPaymentLedger(root);
  const tbank = createTbank({ terminalId: 'terminalDEMO', password: 'fixture',
    fetchImpl: async () => Response.json({ Success: true, PaymentURL: 'https://pay.example.test/o', PaymentId: '5', Status: 'NEW' }) });
  const server = createServer({ config, tbank, paymentLedger, auth: { resolveBearer: async () => null } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const post = (body) => fetch('http://127.0.0.1:' + server.address().port + '/v1/payments/tbank/init', {
    method: 'POST', headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const code = newRefCode();
  assert.equal((await post({ installation_id: 'site_x1', tariff_id: 'max', defer: true, reserve_ref: code.toUpperCase() })).status, 200);
  assert.equal((await post({ installation_id: 'site_x2', tariff_id: 'max', defer: true, reserve_ref: 'tag:vip' })).status, 200);
  assert.equal((await paymentLedger.forInstallation('site_x1'))[0].ref, code);
  assert.equal((await paymentLedger.forInstallation('site_x2'))[0].ref, undefined);
});

test('ref-link new reserves a free server and prints the client link, refuses a busy or reserved one', async () => {
  const calls = [];
  const servers = [
    { id: 'srv_free', host: '203.0.113.50', status: 'free' },
    { id: 'srv_busy', host: '203.0.113.51', status: 'held' },
    { id: 'srv_taken', host: '203.0.113.52', status: 'free', reserved_for: 'email:a@b.test' },
  ];
  const fetchImpl = async (url, options) => {
    calls.push({ url, method: options.method, body: options.body ? JSON.parse(options.body) : null });
    if (url.endsWith('/v1/pools/servers') && options.method === 'GET') return Response.json({ records: servers });
    return Response.json({ id: 'srv_free', host: '203.0.113.50', reserved_for: 'x' });
  };
  const env = { PORTAL_URL: 'https://portal.test', PORTAL_SERVICE_TOKEN: 'secret', fetchImpl };
  const lines = [];
  assert.equal(await refLinkMain(['new', '--server', 'srv_free', '--lang', 'ru'], env, (text) => lines.push(text)), 0);
  const reserve = calls.find((call) => call.url.endsWith('/reserve'));
  assert.match(reserve.body.reserved_for, /^tag:r-[a-z2-7]{26}$/);
  const link = new URL(lines.at(-1));
  assert.equal(link.origin, 'https://aide.win');
  assert.equal('tag:' + link.searchParams.get('ref'), reserve.body.reserved_for);
  assert.equal(link.searchParams.get('plan'), 'max');
  await assert.rejects(() => refLinkMain(['new', '--server', 'srv_busy'], env, () => {}), /занят/);
  await assert.rejects(() => refLinkMain(['new', '--server', 'srv_taken'], env, () => {}), /уже есть бронь/);
  assert.equal(await refLinkMain(['new', '--server', 'srv_taken', '--force'], env, () => {}), 0);
  assert.equal(refLink({ site: 'https://x.test', code: 'r-a' }), 'https://x.test/?ref=r-a&plan=max');
});

