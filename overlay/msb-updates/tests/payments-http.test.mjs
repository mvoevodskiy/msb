import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createServer } from '../src/api/server.mjs';
import { loadConfig } from '../src/config.mjs';
import { createGrants } from '../src/jobs/grants.mjs';
import { createJobService } from '../src/jobs/service.mjs';
import { createPaymentLedger } from '../src/payments/ledger.mjs';
import { createTbank } from '../src/payments/tbank.mjs';
import { createClientStore } from '../src/store/clients.mjs';

async function paymentPortal(t, ctx) {
  const server = createServer({ ...ctx, auth: { resolveBearer: async () => null } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  return async (action, body) => {
    const response = await fetch(`${base}/v1/payments/tbank/${action}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ctx.config.portalServiceToken}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
}

test('checkout Init overrides the terminal callback only for an explicit public portal URL', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'msb-callback-'));
  t.after(() => rm(root, { recursive: true }));
  const cases = [
    [{}, undefined],
    [{ PUBLIC_BASE_URL: '   ', UPDATES_BASE_URL: 'https://updates.example.test' }, undefined],
    [{ PUBLIC_BASE_URL: 'https://portal.example.test/' }, 'https://portal.example.test/v1/payments/tbank/notify'],
  ];
  for (const [env, expected] of cases) {
    const config = loadConfig({ MSB_UPDATES_DATA: root, PORTAL_SERVICE_TOKEN: 'fixture', ...env });
    let sent;
    const tbank = createTbank({
      terminalId: 'terminalDEMO', password: 'fixture',
      fetchImpl: async (_url, options) => {
        sent = JSON.parse(options.body);
        return Response.json({ Success: true, PaymentURL: 'https://pay.example.test/order', PaymentId: '77', Status: 'NEW' });
      },
    });
    const post = await paymentPortal(t, { config, tbank });
    await post('init', { installation_id: 'site_order', tariff_id: 'full' });
    assert.equal(sent.NotificationURL, expected);
  }
});

test('sync returns recorded refunds in payment creation order without rechecking them at the bank', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'msb-refund-sync-'));
  t.after(() => rm(root, { recursive: true }));
  const config = loadConfig({ MSB_UPDATES_DATA: root, PORTAL_SERVICE_TOKEN: 'fixture' });
  const paymentLedger = createPaymentLedger(root);
  const queried = [];
  const tbank = { configured: true, state: async id => {
    queried.push(id);
    return { status: 'CONFIRMED' };
  } };
  const post = await paymentPortal(t, { config, tbank, paymentLedger, jobs: createJobService(root) });
  const installation_id = 'site_refund';
  const sync = async () => (await post('sync', { installation_id })).status;
  const record = (id, status) => paymentLedger.add({
    installation_id, order_id: 'order_' + id, payment_id: id, tariff_id: 'full', status,
  });

  assert.equal(await sync(), 'none');
  await record('1', 'refunded');
  assert.equal(await sync(), 'refunded');
  assert.equal(await sync(), 'refunded');
  assert.deepEqual(queried, []);
  await record('2', 'confirmed');
  assert.equal(await sync(), 'confirmed');
  await record('3', 'refunded');
  assert.equal(await sync(), 'refunded');
  assert.deepEqual(queried, ['2', '2']);
});

test('an operator refund cancels the pending paid right before bot readiness', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'msb-grant-refund-'));
  t.after(() => rm(root, { recursive: true }));
  const config = loadConfig({ MSB_UPDATES_DATA: root, PORTAL_SERVICE_TOKEN: 'fixture' });
  const jobs = createJobService(root);
  const grants = createGrants(root);
  const paymentLedger = createPaymentLedger(root);
  const installation_id = 'site_waiting';
  await paymentLedger.add({ installation_id, tariff_id: 'full', order_id: 'ord', payment_id: 'p',
    amount: 1000, status: 'pending', defer: true });
  const tbank = {
    configured: true,
    state: async () => ({ status: 'CONFIRMED' }),
    cancel: async () => ({ status: 'REFUNDED' }),
  };
  const post = await paymentPortal(t, { config, jobs, grants, paymentLedger, tbank });
  assert.equal((await post('sync', { installation_id })).status, 'confirmed');
  assert.equal((await grants.get(installation_id)).status, 'waiting');
  assert.equal((await post('refund', { installation_id })).status, 'refunded');
  assert.equal((await grants.get(installation_id)).status, 'refunded');
  assert.equal(await jobs.subscription(installation_id), null);
});

test('the server can name its own IP without the service token', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'msb-announce-'));
  t.after(() => rm(root, { recursive: true }));
  const config = loadConfig({ MSB_UPDATES_DATA: root, PORTAL_SERVICE_TOKEN: 'fixture' });
  const server = createServer({
    config,
    auth: { resolveBearer: async () => null },
    clients: createClientStore(root),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const announced = await fetch(`${base}/v1/payments/host-announce`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: 'missing', host: '203.0.113.9', ssh_user: 'root' }),
  });
  assert.equal(announced.status, 404);
  assert.equal((await announced.json()).error, 'not_found');
  const locked = await fetch(`${base}/v1/payments/host-offer`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ installation_id: 'site_missing' }),
  });
  assert.equal(locked.status, 401);
});
