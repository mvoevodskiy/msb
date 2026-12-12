import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createJobService } from '../src/jobs/service.mjs';
import { createGrants } from '../src/jobs/grants.mjs';
import { acceptGrant, fulfillGrant } from '../src/payments/access.mjs';
import { applyBankStatus } from '../src/payments/apply.mjs';
import { createPaymentLedger } from '../src/payments/ledger.mjs';
import { createTbank } from '../src/payments/tbank.mjs';

function dir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'msb-grant-'));
}

function bank() {
  const calls = [];
  const api = createTbank({
    terminalId: 'terminalDEMO',
    password: 'secret',
    fetchImpl: async (url, options) => {
      calls.push(JSON.parse(options.body));
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ Success: true, PaymentURL: 'https://pay.example/sandbox', PaymentId: '9', Status: 'NEW' }),
      };
    },
  });
  return { api, calls };
}

function ctx(root, clients = null) {
  return {
    jobs: createJobService(root),
    grants: createGrants(root),
    ledger: createPaymentLedger(root),
    clients,
    config: { dataDir: root },
    dataDir: root,
  };
}

test('without a bot the tariff waits and the bank stays closed', async () => {
  const root = dir();
  const { api, calls } = bank();
  const base = ctx(root);
  const waiting = await acceptGrant({ ...base, bank: api }, {
    installation_id: 'srv_wait', tariff_id: 'start', term: 'month', pay: true,
  });
  assert.equal(waiting.status, 'waiting');
  assert.equal(calls.length, 0);
  assert.equal(await base.jobs.subscription('srv_wait'), null);
});

test('a ready bot without payment starts a month from activation', async () => {
  const root = dir();
  const clients = { async getInstallation() { return { bot_installed: true }; } };
  const base = ctx(root, clients);
  const { api } = bank();
  const started = await acceptGrant({ ...base, bank: api }, {
    installation_id: 'srv_ready', tariff_id: 'full', term: 'month', pay: false,
  });
  assert.equal(started.status, 'active');
  assert.equal(started.tariffId, 'full');
  const end = new Date(started.periodEnd).getTime();
  const span = end - Date.now();
  assert.ok(span > 29 * 24 * 60 * 60 * 1000 && span < 31 * 24 * 60 * 60 * 1000);
});

test('a short custom term with payment is refused and a longer one opens the bank', async () => {
  const root = dir();
  const clients = { async getInstallation() { return { bot_installed: true }; } };
  const base = ctx(root, clients);
  const { api, calls } = bank();
  const soon = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString();
  await assert.rejects(() => acceptGrant({ ...base, bank: api }, {
    installation_id: 'srv_short', tariff_id: 'start', term: 'until', until: soon, pay: true,
  }), /zero_months/);
  const later = new Date(Date.now() + 50 * 24 * 60 * 60 * 1000).toISOString();
  const opened = await acceptGrant({ ...base, bank: api }, {
    installation_id: 'srv_long', tariff_id: 'start', term: 'until', until: later, pay: true,
  });
  assert.equal(opened.status, 'awaiting_payment');
  assert.equal(opened.months, 2);
  assert.equal(calls.at(-1).Amount, 500000);
  assert.equal(calls.at(-1).Recurrent, undefined);
});

test('a confirmed deferred payment marks the grant paid so readiness does not charge again', async () => {
  const root = dir();
  const base = ctx(root);
  await base.ledger.add({
    order_id: 'ord1', payment_id: 'pay1', installation_id: 'srv_paid', tariff_id: 'start',
    amount: 250000, status: 'pending', defer: true, days: 30, access_from: '2026-06-01T00:00:00.000Z',
  });
  const applied = await applyBankStatus({
    ...base,
    notice: { OrderId: 'ord1', PaymentId: 'pay1', Status: 'CONFIRMED' },
  });
  assert.equal(applied.status, 'confirmed');
  const grant = await base.grants.get('srv_paid');
  assert.equal(grant.paid, true);
  assert.equal(grant.status, 'active');
  assert.equal((await base.jobs.subscription('srv_paid')).period_end, '2026-07-01T00:00:00.000Z');
});

test('bot readiness starts a paid grant that was waiting', async () => {
  const root = dir();
  const base = ctx(root);
  await base.grants.save({
    installation_id: 'srv_late',
    tariff_id: 'start',
    term: 'month',
    pay: false,
    paid: true,
    days: 30,
    months: 1,
    status: 'waiting',
    source: 'auto',
  });
  const started = await fulfillGrant(base, 'srv_late', new Date('2026-06-01T00:00:00.000Z'));
  assert.equal(started.periodEnd, '2026-07-01T00:00:00.000Z');
  assert.equal((await base.jobs.subscription('srv_late')).tariff_id, 'start');
});

test('a fully refunded deferred grant cannot start when the installation finishes', async () => {
  const base = ctx(dir());
  const id = 'site_waiting';
  const row = { installation_id: id, tariff_id: 'start', amount: 500, status: 'pending', defer: true };
  const update = (order, status, extra = {}) => applyBankStatus({
    ...base, notice: { OrderId: order, Status: status, ...extra },
  });
  const ready = () => fulfillGrant(base, id, new Date('2026-12-01T00:00:00Z'));
  await base.ledger.add({ ...row, order_id: 'first', payment_id: '1' });
  await update('first', 'CONFIRMED');
  await update('first', 'PARTIAL_REFUNDED', { refunded: 200 });
  assert.equal((await base.grants.get(id)).status, 'waiting');
  await update('first', 'REFUNDED');
  assert.equal(await ready(), null);
  assert.equal(await base.jobs.subscription(id), null);
  assert.equal((await base.grants.get(id)).status, 'refunded');
  assert.equal(await ready(), null);

  for (const [order, payment] of [['second', '2'], ['third', '3']]) {
    await base.ledger.add({ ...row, order_id: order, payment_id: payment });
    await update(order, 'CONFIRMED');
  }
  await update('second', 'REFUNDED');
  assert.equal((await ready()).status, 'active');
});

test('a legacy waiting grant whose deferred payments were fully refunded stays inactive', async () => {
  const base = ctx(dir());
  const id = 'legacy_waiting';
  await base.grants.save({ installation_id: id, tariff_id: 'full', paid: true, pay: true, status: 'waiting', source: 'auto' });
  await base.ledger.add({ installation_id: id, tariff_id: 'full', order_id: 'old', payment_id: '1', defer: true, status: 'refunded' });
  assert.equal(await fulfillGrant(base, id, new Date('2026-12-01T00:00:00Z')), null);
  assert.equal(await base.jobs.subscription(id), null);
  await base.grants.save({ installation_id: id, tariff_id: 'full', paid: true, pay: true, status: 'waiting', source: 'auto' });
  await base.ledger.add({ installation_id: id, tariff_id: 'full', order_id: 'other', payment_id: '2', defer: true, status: 'confirmed' });
  assert.equal((await fulfillGrant(base, id, new Date('2026-12-01T00:00:00Z'))).status, 'active');
});
