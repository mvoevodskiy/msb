import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createJobService } from '../src/jobs/service.mjs';
import { applyBankStatus } from '../src/payments/apply.mjs';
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
  const link = await bank.init({ amount: 250000, orderId: 'p2', description: 'Тариф start' });
  assert.equal(link.sandbox, true);
  assert.equal(seen.includes('rest-api-test.tinkoff.ru/v2/Init'), true);
  assert.equal(seen.includes('4300'), false);
  assert.equal(seen.includes('secret'), false);
  const forbidden = createTbank({
    terminalId: 'terminalDEMO',
    password: 'secret',
    fetchImpl: async () => ({ ok: false, status: 403, text: async () => '' }),
  });
  await assert.rejects(() => forbidden.init({ amount: 1000, orderId: 'p3', description: 'x' }), /tbank_forbidden/);
});
