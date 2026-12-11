import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createJobService } from '../src/jobs/service.mjs';
import { applyBankStatus } from '../src/payments/apply.mjs';
import { createChargeState, forgetRebill } from '../src/payments/charge.mjs';
import { createPaymentLedger } from '../src/payments/ledger.mjs';
import { createTbank, tbankHost, tbankNoticeOk, tbankToken } from '../src/payments/tbank.mjs';

function dir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'msb-pay-'));
}

test('the sandbox token is the sorted scalar digest and a demo terminal stays in the sandbox', () => {
  const digest = tbankToken({ Amount: 100, OrderId: '1', TerminalKey: 'Test' }, 'password');
  assert.equal(digest, tbankToken({ TerminalKey: 'Test', OrderId: '1', Amount: 100, Receipt: { Email: 'a@b.c' } }, 'password'));
  assert.equal(tbankNoticeOk({ Amount: 100, OrderId: '1', TerminalKey: 'Test', Token: digest }, 'password'), true);
  assert.equal(tbankNoticeOk({ Amount: 100, Token: digest }, 'other'), false);
  assert.equal(tbankHost('1795892922740DEMO', false).includes('rest-api-test'), true);
});

test('a confirmed sandbox payment activates the tariff and a refund clears it', async () => {
  const root = dir();
  const jobs = createJobService(root);
  const ledger = createPaymentLedger(root);
  await ledger.add({
    order_id: 'p1', payment_id: '10', installation_id: 'srv_pay', tariff_id: 'start', amount: 250000, status: 'pending',
  });
  const paid = await applyBankStatus({
    jobs, ledger, notice: { OrderId: 'p1', PaymentId: '10', Status: 'CONFIRMED' },
  });
  assert.equal(paid.status, 'confirmed');
  assert.equal((await jobs.subscription('srv_pay')).tariff_id, 'start');
  const again = await applyBankStatus({
    jobs, ledger, notice: { OrderId: 'p1', PaymentId: '10', Status: 'CONFIRMED' },
  });
  assert.equal(again.status, 'confirmed');
  const refunded = await applyBankStatus({
    jobs, ledger, notice: { OrderId: 'p1', PaymentId: '10', Status: 'REFUNDED' },
  });
  assert.equal(refunded.status, 'refunded');
  assert.equal(await jobs.subscription('srv_pay'), null);
});

test('a partial refund keeps the tariff until the refunded sum reaches the payment', async () => {
  const root = dir();
  const jobs = createJobService(root);
  const ledger = createPaymentLedger(root);
  await ledger.add({
    order_id: 'p4', payment_id: '11', installation_id: 'srv_part', tariff_id: 'start', amount: 100000, status: 'pending',
  });
  await applyBankStatus({
    jobs, ledger, notice: { OrderId: 'p4', PaymentId: '11', Status: 'CONFIRMED' },
  });
  const partial = await applyBankStatus({
    jobs, ledger, notice: { OrderId: 'p4', PaymentId: '11', Status: 'PARTIAL_REFUNDED', refunded: 40000 },
  });
  assert.equal(partial.status, 'confirmed');
  assert.equal((await jobs.subscription('srv_part')).tariff_id, 'start');
  assert.equal((await ledger.byOrder('p4')).refunded, 40000);
  const rest = await applyBankStatus({
    jobs, ledger, notice: { OrderId: 'p4', PaymentId: '11', Status: 'PARTIAL_REFUNDED', refunded: 100000 },
  });
  assert.equal(rest.status, 'refunded');
  assert.equal(await jobs.subscription('srv_part'), null);
});

test('a partial cancel sends the amount and a full cancel does not', async () => {
  const seen = [];
  const bank = createTbank({
    terminalId: 'terminalDEMO',
    password: 'secret',
    fetchImpl: async (_url, options) => {
      seen.push(JSON.parse(options.body));
      return { ok: true, status: 200, text: async () => JSON.stringify({ Success: true, Status: 'PARTIAL_REFUNDED', PaymentId: '10' }) };
    },
  });
  await bank.cancel('10', 50000);
  await bank.cancel('10');
  assert.equal(seen[0].Amount, 50000);
  assert.equal(seen[1].Amount, undefined);
  assert.equal(seen[0].PaymentId, '10');
});

test('forgetting a card deletes the rebill and the same payment cannot restore it', async () => {
  const root = dir();
  const jobs = createJobService(root);
  const ledger = createPaymentLedger(root);
  const charges = createChargeState(root);
  await ledger.add({
    order_id: 'p5', payment_id: '15', installation_id: 'srv_card', tariff_id: 'start',
    amount: 500, status: 'pending', recurrent: true,
  });
  await applyBankStatus({
    jobs, ledger, charges,
    notice: { OrderId: 'p5', PaymentId: '15', Status: 'CONFIRMED', RebillId: 'old-card' },
  });
  assert.equal((await charges.get('srv_card')).rebill_id, 'old-card');
  await forgetRebill(charges, 'srv_card');
  const forgotten = await charges.get('srv_card');
  assert.equal(forgotten.rebill_id, null);
  assert.equal(forgotten.auto_renew, false);
  assert.equal(JSON.stringify(forgotten).includes('old-card'), false);
  const row = await ledger.byOrder('p5');
  row.status = 'pending';
  await ledger.save(row);
  await applyBankStatus({
    jobs, ledger, charges,
    notice: { OrderId: 'p5', PaymentId: '15', Status: 'CONFIRMED', RebillId: 'old-card' },
  });
  assert.equal((await charges.get('srv_card')).rebill_id, null);
  await ledger.add({
    order_id: 'p6', payment_id: '16', installation_id: 'srv_card', tariff_id: 'start',
    amount: 500, status: 'pending', recurrent: true,
  });
  await applyBankStatus({
    jobs, ledger, charges,
    notice: { OrderId: 'p6', PaymentId: '16', Status: 'CONFIRMED', RebillId: 'new-card' },
  });
  assert.equal((await charges.get('srv_card')).rebill_id, 'new-card');
});

test('init talks to the sandbox and does not send a card number', async () => {
  let seen = '';
  const bank = createTbank({
    terminalId: 'terminalDEMO',
    password: 'secret',
    fetchImpl: async (url, options) => {
      seen = `${url}\n${options.body}`;
      return { ok: true, status: 200, text: async () => JSON.stringify({ Success: true, PaymentURL: 'https://pay.example/sandbox', PaymentId: '77', Status: 'NEW' }) };
    },
  });
  const link = await bank.init({
    amount: 250000, orderId: 'p2', description: 'Тариф start',
    notificationUrl: 'https://pay.example/v1/payments/tbank/notify',
  });
  assert.equal(link.sandbox, true);
  assert.equal(seen.includes('rest-api-test.tinkoff.ru/v2/Init'), true);
  assert.equal(seen.includes('4300'), false);
  assert.equal(seen.includes('secret'), false);
  const sent = JSON.parse(seen.split('\n').slice(1).join('\n'));
  assert.equal(sent.NotificationURL, 'https://pay.example/v1/payments/tbank/notify');
  assert.equal(sent.Token, tbankToken({ ...sent, Token: undefined }, 'secret'));
  const forbidden = createTbank({
    terminalId: 'terminalDEMO',
    password: 'secret',
    fetchImpl: async () => ({ ok: false, status: 403, text: async () => '' }),
  });
  await assert.rejects(() => forbidden.init({ amount: 1000, orderId: 'p3', description: 'x' }), /tbank_forbidden/);
});
