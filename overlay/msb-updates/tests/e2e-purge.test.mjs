import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { purgeTestInstallation, splitJson } from '../src/e2e/purge.mjs';
import { createClientStore } from '../src/store/clients.mjs';
import { createContacts } from '../src/notify/contacts.mjs';
import { createPaymentLedger } from '../src/payments/ledger.mjs';
import { createPoolStore } from '../src/pools/inventory.mjs';
import { createAgentAuthStore } from '../src/pools/agent-auth.mjs';
import { createInstallSecrets } from '../src/store/install-secrets.mjs';

const ID = 'site_0123456789abcdef';
const OTHER = 'site_fedcba9876543210';

function world() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'msb-purge-'));
  return { root, config: { dataDir: root }, clients: createClientStore(root), contacts: createContacts(root),
    ledger: createPaymentLedger(root), pools: createPoolStore(root), agentAuth: createAgentAuthStore(root), secrets: createInstallSecrets(root) };
}

test('split takes rows and keys of one installation only', () => {
  assert.deepEqual(splitJson([{ installation_id: ID }, { installation_id: OTHER }], ID).keep, [{ installation_id: OTHER }]);
  assert.deepEqual(splitJson({ [ID]: { a: 1 }, [OTHER]: { b: 2 } }, ID).keep, { [OTHER]: { b: 2 } });
});

test('an e2e installation moves to e2e-trash, a real one is refused, a live server blocks the purge', async () => {
  const box = world();
  await box.clients.init();
  for (const [id, email] of [[ID, 'e2e+run1@example.com'], [OTHER, 'anna@example.test']]) {
    await box.clients.ensureInstallation({ id, origin: 'site', tariff_id: 'max', status: 'ready' });
    await box.contacts.save({ installation_id: id, email });
    await box.ledger.add({ order_id: 'o-' + id, payment_id: '', installation_id: id, tariff_id: 'max', amount: 0, status: 'confirmed' });
    await box.secrets.write(id, { model_token: 'sk-' + id });
  }
  await box.clients.updateInstallation(ID, { provider_server_id: '123', status: 'ready' });
  await assert.rejects(purgeTestInstallation(box, OTHER), /not_test_data/);
  await assert.rejects(purgeTestInstallation(box, ID), /server_still_exists/);
  await box.clients.updateInstallation(ID, { status: 'deleted' });
  await box.pools.addModel({ provider: 'fixture', label: 'e2e', secret: 'sk-e2e' });
  await box.pools.claimModel(ID);
  const done = await purgeTestInstallation(box, ID);
  assert.equal(done.purged, true);
  assert.ok(done.released.some((item) => item.startsWith('models:')));
  assert.ok(done.moved.includes('installation'));
  assert.ok(done.moved.includes('jobs/payments.json'));
  assert.equal(await box.clients.getInstallation(ID), null);
  assert.ok(await box.clients.getInstallation(OTHER));
  assert.equal((await box.ledger.forInstallation(ID)).length, 0);
  assert.equal((await box.ledger.forInstallation(OTHER)).length, 1);
  assert.equal((await box.contacts.get(OTHER)).email, 'anna@example.test');
  const trash = fs.readdirSync(path.join(box.root, 'e2e-trash'));
  assert.equal(trash.length, 1);
  assert.equal((fs.statSync(path.join(box.root, 'e2e-trash', trash[0])).mode & 0o777).toString(8), '700');
});
