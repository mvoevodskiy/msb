import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createPoolStore, cleanReserve } from '../src/pools/inventory.mjs';
import { createClientStore } from '../src/store/clients.mjs';
import { createJobService } from '../src/jobs/service.mjs';
import { createGrants } from '../src/jobs/grants.mjs';
import { createPaymentLedger } from '../src/payments/ledger.mjs';
import { applyBankStatus } from '../src/payments/apply.mjs';
import { startPaidInstall } from '../src/payments/provision.mjs';
import { createContacts } from '../src/notify/contacts.mjs';

function dir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'msb-reserve-'));
}

async function paid(box, id) {
  await box.ledger.add({ order_id: 'ord-' + id, payment_id: 'pay-' + id, installation_id: id, tariff_id: 'max', amount: 1, status: 'pending', defer: true });
  await applyBankStatus({ jobs: box.jobs, ledger: box.ledger, grants: box.grants, clients: box.clients,
    notice: { OrderId: 'ord-' + id, PaymentId: 'pay-' + id, Status: 'CONFIRMED' } });
  return startPaidInstall({ ...box, row: await box.ledger.byOrder('ord-' + id) });
}

function world(root, envPlatform) {
  return { root, clients: createClientStore(root), jobs: createJobService(root), grants: createGrants(root),
    ledger: createPaymentLedger(root), pools: createPoolStore(root, { envPlatform }), contacts: createContacts(root) };
}

test('reserve keys are normalized and junk is refused', () => {
  assert.equal(cleanReserve('VIP'), 'tag:vip');
  assert.equal(cleanReserve('Email:Boss@Example.test'), 'email:boss@example.test');
  assert.equal(cleanReserve(''), null);
  assert.throws(() => cleanReserve('phone:1'), /bad_reserve/);
  assert.throws(() => cleanReserve('tag:a b'), /bad_reserve/);
});

test('a reserved server goes only to its client, the general flow does not see it', async () => {
  const pools = createPoolStore(dir());
  const reserved = await pools.addServer({ host: '203.0.113.70', reserved_for: 'email:boss@example.test' });
  assert.equal(reserved.reserved_for, 'email:boss@example.test');
  assert.equal(await pools.claimServer('site_a'), null);
  const got = await pools.claimServer('site_b', { keys: ['email:BOSS@example.test'] });
  assert.equal(got.id, reserved.id);
  const summary = await pools.summary();
  assert.equal(summary.servers.free, 0);
  assert.equal(summary.servers.held, 1);
  await pools.release('servers', 'site_b');
  const after = (await pools.list('servers'))[0];
  assert.equal(after.reserved_for, 'email:boss@example.test');
  await pools.reserveServer(reserved.id, null);
  assert.equal((await pools.claimServer('site_c')).id, reserved.id);
});

test('replace mode creates a machine for strangers but gives the reserved client his server', async () => {
  const box = world(dir(), { provider: 'netangels', token: 'na-token', mode: 'replace' });
  await box.pools.addServer({ host: '203.0.113.80', reserved_for: 'tag:friends' });
  await box.pools.addServer({ host: '203.0.113.81' });
  const stranger = await paid(box, 'site_stranger');
  assert.equal(stranger.status, 'creating');
  assert.equal((await box.clients.getInstallation('site_stranger')).host, null);
  assert.equal((await box.clients.getInstallation('site_stranger')).platform_account_id, 'pool-platform');

  await box.clients.ensureInstallation({ id: 'site_friend', origin: 'site', tariff_id: 'max', status: 'paid' });
  await box.clients.updateInstallation('site_friend', { reserve_tag: 'friends' });
  await paid(box, 'site_friend');
  const friend = await box.clients.getInstallation('site_friend');
  assert.equal(friend.host, '203.0.113.80');
  const unreserved = (await box.pools.list('servers')).find((row) => row.host === '203.0.113.81');
  assert.equal(unreserved.status, 'free');
});

test('the contact e-mail of an order matches an e-mail reservation', async () => {
  const box = world(dir(), null);
  await box.pools.addServer({ host: '203.0.113.90', reserved_for: 'email:vip@example.test' });
  await box.contacts.save({ installation_id: 'site_vip', email: 'VIP@example.test' });
  await paid(box, 'site_vip');
  assert.equal((await box.clients.getInstallation('site_vip')).host, '203.0.113.90');
  const other = await paid(box, 'site_other');
  assert.equal(other.status, 'no_server');
});
