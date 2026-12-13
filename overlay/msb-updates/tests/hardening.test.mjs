import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createJobService } from '../src/jobs/service.mjs';
import { createGrants } from '../src/jobs/grants.mjs';
import { applyBankStatus } from '../src/payments/apply.mjs';
import { confirmExternal } from '../src/payments/http.mjs';
import { createPaymentLedger } from '../src/payments/ledger.mjs';
import {
  acceptBotToken, acceptHostAddress, isPublicHost, resumePaidInstall, retryWaiting, startPaidInstall,
} from '../src/payments/provision.mjs';
import { tbankReceipt } from '../src/payments/tbank.mjs';
import { bindStart } from '../src/notify/bind.mjs';
import { createPoolStore } from '../src/pools/inventory.mjs';
import { buildUpdatesUrlScript } from '../src/ssh/updates-url.mjs';
import { createClientStore } from '../src/store/clients.mjs';
import { createInstallSecrets } from '../src/store/install-secrets.mjs';
import { createIntentStore } from '../src/store/intents.mjs';
import { createSecretBox } from '../src/store/secrets.mjs';

const BOT = '123456:abcdefghijklmnopqrstuvwxyz';

function world() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'msb-hard-'));
  return {
    root,
    config: { dataDir: root },
    clients: createClientStore(root),
    jobs: createJobService(root),
    grants: createGrants(root),
    pools: createPoolStore(root),
    secrets: createInstallSecrets(root),
    secretBox: createSecretBox(),
    ledger: createPaymentLedger(root),
    intents: createIntentStore(root),
    telegramGetMe: async () => 'aide_client_bot',
  };
}

async function pay(box, id, tariff) {
  await box.ledger.add({
    order_id: `ord-${id}`, payment_id: `pay-${id}`, installation_id: id, tariff_id: tariff, amount: 100, status: 'pending', defer: true,
  });
  await applyBankStatus({ ...box, notice: { OrderId: `ord-${id}`, PaymentId: `pay-${id}`, Status: 'CONFIRMED' } });
  return startPaidInstall({ ...box, row: await box.ledger.byOrder(`ord-${id}`) });
}

test('only public addresses are accepted and one active host belongs to one order', async () => {
  for (const bad of ['127.0.0.1', 'localhost', '10.1.2.3', '172.16.0.5', '172.31.255.1', '192.168.1.10', '169.254.1.1', '0.0.0.0', '::1', 'fe80::1', 'fd00::5', 'box.local']) {
    assert.equal(isPublicHost(bad), false, bad);
  }
  for (const good of ['203.0.113.7', '172.32.0.1', '2a01:4f8::1', 'srv.example.com']) assert.equal(isPublicHost(good), true, good);
  const box = world();
  await pay(box, 'site_aaaa000000000001', 'full');
  await pay(box, 'site_aaaa000000000002', 'full');
  await assert.rejects(() => acceptHostAddress({ ...box, installationId: 'site_aaaa000000000001', host: '192.168.0.10' }), (err) => err.code === 'bad_host');
  await acceptHostAddress({ ...box, installationId: 'site_aaaa000000000001', host: '203.0.113.20' });
  await assert.rejects(() => acceptHostAddress({ ...box, installationId: 'site_aaaa000000000002', host: '203.0.113.20' }), (err) => err.code === 'host_taken');
});

test('a background pass picks up no_server after a refill and no_bot after a bot is added', async () => {
  const box = world();
  const id = 'site_bbbb000000000001';
  assert.equal((await pay(box, id, 'max')).status, 'no_server');
  await box.pools.addServer({ host: '203.0.113.30' });
  await retryWaiting(box);
  const rec = await box.clients.getInstallation(id);
  assert.equal(rec.status, 'creating');
  assert.equal(rec.host, '203.0.113.30');
  assert.equal((await acceptBotToken({ ...box, installationId: id, skip: true })).status, 'no_bot');
  await box.pools.addBot({ label: 'b', secret: BOT, username: 'pool_aide_bot' });
  await retryWaiting(box);
  assert.equal((await box.clients.getInstallation(id)).pool_bot_id ? true : false, true);
});

test('a background pass redelivers the model once the pool has one', async () => {
  const box = world();
  const id = 'site_cccc000000000001';
  await box.pools.addServer({ host: '203.0.113.40' });
  await pay(box, id, 'max');
  await box.clients.updateInstallation(id, { bot_installed: true });
  const deliverModel = async () => ({ ok: true });
  assert.equal((await resumePaidInstall({ ...box, deliverModel, installationId: id, at: new Date() })).status, 'no_model');
  await box.pools.addModel({ provider: 'anthropic', label: 'm', secret: 'sk-ant-9' });
  await retryWaiting({ ...box, deliverModel });
  assert.equal((await box.clients.getInstallation(id)).status, 'ready');
});

test('a refund releases pooled resources and marks the order refunded', async () => {
  const box = world();
  const id = 'site_dddd000000000001';
  await box.pools.addServer({ host: '203.0.113.50' });
  await pay(box, id, 'max');
  assert.equal((await box.pools.summary()).servers.held, 1);
  await applyBankStatus({ ...box, notice: { OrderId: `ord-${id}`, PaymentId: `pay-${id}`, Status: 'REFUNDED' } });
  assert.equal((await box.pools.summary()).servers.free, 1);
  const rec = await box.clients.getInstallation(id);
  assert.equal(rec.status, 'refunded');
  assert.equal(rec.pool_server_id, null);
});

test('notify and sync on the same order are applied one after another', async () => {
  const box = world();
  await box.ledger.add({ order_id: 'ord-race', payment_id: 'pay-race', installation_id: 'site_eeee000000000001', tariff_id: 'full', amount: 100, status: 'pending' });
  const notice = { OrderId: 'ord-race', PaymentId: 'pay-race', Status: 'CONFIRMED' };
  await Promise.all([applyBankStatus({ ...box, notice }), applyBankStatus({ ...box, notice })]);
  const jobs = await box.jobs.listFor('site_eeee000000000001', 'tariff_activate');
  assert.equal(jobs.length, 1);
});

test('an external (non-RUB) payment confirmed in CRM starts the same install branch', async () => {
  const box = world();
  const id = 'site_ffff000000000001';
  const first = await confirmExternal(box, { installation_id: id, tariff_id: 'full', currency: 'EUR', amount: 70 });
  assert.equal(first.status, 'confirmed');
  assert.equal(first.provision.status, 'awaiting_server');
  const again = await confirmExternal(box, { installation_id: id, tariff_id: 'full' });
  assert.equal(again.status, 'confirmed');
  assert.equal((await box.ledger.forInstallation(id)).length, 1);
  const rec = await box.clients.getInstallation(id);
  assert.equal(rec.origin, 'site');
  await assert.rejects(() => confirmExternal(box, { installation_id: 'srv_1', tariff_id: 'full' }), (err) => err.code === 'bad_order');
});

test('the receipt carries email, taxation and one service item', () => {
  const receipt = tbankReceipt({ email: 'a@b.ru', amount: 250000, name: 'Тариф start' });
  assert.deepEqual(receipt, {
    Email: 'a@b.ru', Taxation: 'usn_income',
    Items: [{ Name: 'Тариф start', Price: 250000, Quantity: 1, Amount: 250000, Tax: 'none', PaymentMethod: 'full_payment', PaymentObject: 'service' }],
  });
  assert.equal(tbankReceipt({ email: 'nope', amount: 1 }), null);
});

test('a chat cannot take over an order bound to another chat', async () => {
  const rows = new Map();
  const contacts = { get: async (id) => rows.get(id) || null, save: async (row) => rows.set(row.installation_id, { ...(rows.get(row.installation_id) || {}), ...row }) };
  const msg = (chat) => ({ message: { chat: { id: chat }, text: '/start site_1' } });
  assert.equal((await bindStart(contacts, msg(1))).bound, true);
  assert.equal((await bindStart(contacts, msg(1))).bound, true);
  const stolen = await bindStart(contacts, msg(2));
  assert.equal(stolen.bound, false);
  assert.equal(rows.get('site_1').telegram_chat_id, 1);
});

test('the updates URL file belongs to the seat user', () => {
  assert.match(buildUpdatesUrlScript('https://p', 1, 't', 'anna'), /chown anna:anna "\$envf"/);
  assert.match(buildUpdatesUrlScript('https://p', 1, 't'), /chown client:client "\$envf"/);
});
