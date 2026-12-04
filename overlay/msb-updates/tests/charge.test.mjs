import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createJobService } from '../src/jobs/service.mjs';
import { createChargeState } from '../src/payments/charge.mjs';
import { createPaymentLedger } from '../src/payments/ledger.mjs';
import { collectRenewals } from '../src/payments/renew.mjs';
import { createTbank } from '../src/payments/tbank.mjs';

function dir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'msb-charge-'));
}

async function subscribed(root, end) {
  const jobs = createJobService(root);
  const job = await jobs.enqueue({
    type: 'tariff_activate',
    installation_id: 'srv_live',
    source: 'manual',
    payload: { tariff_id: 'start', period_end: end },
  });
  await jobs.complete(job.id);
  return jobs;
}

function bank(reply) {
  const calls = [];
  const api = createTbank({
    terminalId: 'terminalDEMO',
    password: 'secret',
    fetchImpl: async (url, options) => {
      const body = JSON.parse(options.body);
      calls.push({ url, body });
      const charge = url.endsWith('/Charge');
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify(charge ? reply(body) : {
          Success: true, PaymentId: '55', Status: 'NEW', PaymentURL: 'https://pay.example/sandbox',
        }),
      };
    },
  });
  return { api, calls };
}

test('two bank refusals stop before a third charge', async () => {
  const root = dir();
  const end = '2026-12-28T00:00:00Z';
  const jobs = await subscribed(root, end);
  const charges = createChargeState(root);
  const state = await charges.get('srv_live');
  state.rebill_id = '77';
  await charges.save(state);
  const { api, calls } = bank(() => ({ Success: false, Status: 'REJECTED' }));
  const first = await collectRenewals({
    jobs, bank: api, ledger: createPaymentLedger(root), charges, now: new Date('2026-12-27T12:00:00Z'),
  });
  assert.equal(first[0].status, 'failed');
  assert.equal((await charges.get('srv_live')).attempts, 1);
  const second = await collectRenewals({
    jobs, bank: api, ledger: createPaymentLedger(root), charges, now: new Date('2026-12-28T12:00:00Z'),
  });
  assert.equal(second[0].status, 'failed');
  const third = await collectRenewals({
    jobs, bank: api, ledger: createPaymentLedger(root), charges, now: new Date('2026-12-28T18:00:00Z'),
  });
  assert.equal(third.length, 0);
  const chargeCalls = calls.filter((item) => item.url.endsWith('/Charge'));
  assert.equal(chargeCalls.length, 2);
  assert.equal(chargeCalls[0].body.RebillId, '77');
  assert.equal(JSON.stringify(chargeCalls[0].body).includes('4300'), false);
  assert.equal(chargeCalls[0].url.includes('rest-api-test.tinkoff.ru'), true);
});

test('a saved rebill is charged once and the same period is not extended twice', async () => {
  const root = dir();
  const end = '2026-12-28T00:00:00Z';
  const jobs = await subscribed(root, end);
  const charges = createChargeState(root);
  const state = await charges.get('srv_live');
  state.rebill_id = '77';
  await charges.save(state);
  const { api, calls } = bank(() => ({ Success: true, Status: 'CONFIRMED', PaymentId: '55', RebillId: '77' }));
  const now = new Date('2026-12-27T12:00:00Z');
  await collectRenewals({ jobs, bank: api, ledger: createPaymentLedger(root), charges, now });
  const sub = await jobs.subscription('srv_live');
  assert.equal(sub.period_end, '2027-01-27T00:00:00.000Z');
  await collectRenewals({ jobs, bank: api, ledger: createPaymentLedger(root), charges, now });
  assert.equal((await jobs.subscription('srv_live')).period_end, sub.period_end);
  assert.equal(calls.filter((item) => item.url.endsWith('/Charge')).length, 1);
});

test('without a rebill the renewal is a parent init and not a charge', async () => {
  const root = dir();
  const jobs = await subscribed(root, '2026-12-28T00:00:00Z');
  const charges = createChargeState(root);
  const { api, calls } = bank(() => ({ Success: true, Status: 'NEW' }));
  const now = new Date('2026-12-27T12:00:00Z');
  await collectRenewals({ jobs, bank: api, ledger: createPaymentLedger(root), charges, now });
  assert.equal(calls.some((item) => item.url.endsWith('/Charge')), false);
  const init = calls.find((item) => item.url.endsWith('/Init'));
  assert.equal(init.body.Recurrent, 'Y');
  assert.equal(init.body.CustomerKey, 'srv_live');
  await collectRenewals({ jobs, bank: api, ledger: createPaymentLedger(root), charges, now });
  assert.equal(calls.filter((item) => item.url.endsWith('/Init')).length, 1);
});

test('a missing terminal and a switched-off renewal do not call the bank', async () => {
  const root = dir();
  const jobs = await subscribed(root, '2026-12-28T00:00:00Z');
  const charges = createChargeState(root);
  let calls = 0;
  const off = createTbank({ terminalId: '', password: '', fetchImpl: async () => { calls += 1; return { ok: true, status: 200, text: async () => '{}' }; } });
  const now = new Date('2026-12-27T12:00:00Z');
  assert.deepEqual(await collectRenewals({
    jobs, bank: off, ledger: createPaymentLedger(root), charges, now,
  }), []);
  const state = await charges.get('srv_live');
  state.rebill_id = '77';
  state.auto_renew = false;
  await charges.save(state);
  const { api, calls: live } = bank(() => ({ Success: true, Status: 'NEW', PaymentURL: 'https://pay.example/once' }));
  await collectRenewals({ jobs, bank: api, ledger: createPaymentLedger(root), charges, now });
  assert.equal(calls, 0);
  const once = live.find((item) => item.url.endsWith('/Init'));
  assert.equal(once.body.Recurrent, undefined);
  assert.equal(live.some((item) => item.url.endsWith('/Charge')), false);
});
