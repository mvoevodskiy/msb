// Одно продление за проход. Банк зовётся только на шаге charge или parent_init.
// Отказ банка тратит попытку. Недоступный банк попытку не тратит.
// Проверка: tests/charge.test.mjs.

import { randomBytes } from 'node:crypto';
import { readNumbers } from '../jobs/numbers.mjs';
import { applyBankStatus } from './apply.mjs';
import { renewalStep } from './charge.mjs';

export async function collectRenewals({ jobs, bank, ledger, charges, clients = null, now = new Date() }) {
  if (!bank?.configured || !jobs || !ledger || !charges) return [];
  const numbers = await jobs.readNumbers();
  const done = [];
  for (const row of await jobs.listSubscriptions()) {
    // Архивная установка не продлевается и не списывается.
    if (clients && (await clients.getInstallation(row.installation_id))?.archived_at) continue;
    const price = numbers.tariffs?.[row.tariff_id]?.price_month;
    if (!price) continue;
    const state = await charges.get(row.installation_id);
    const step = renewalStep({
      now,
      periodEnd: row.period_end,
      attempts: state.attempts,
      autoRenew: state.auto_renew !== false,
      hasRebill: Boolean(state.rebill_id),
      pending: Boolean(state.pending_payment_id),
      renewBeforeHours: numbers.renew_before_hours,
    });
    if (step === 'not_due') continue;
    const orderId = `c${randomBytes(12).toString('hex')}`.slice(0, 36);
    const amount = price * 100;
    try {
      if (step === 'parent_init' || step === 'pay_link') {
        const link = await bank.init({
          amount,
          orderId,
          description: `Продление ${row.tariff_id}`,
          customerKey: row.installation_id,
          recurrent: step === 'parent_init',
        });
        await ledger.add({
          order_id: orderId,
          payment_id: link.paymentId,
          installation_id: row.installation_id,
          tariff_id: row.tariff_id,
          amount,
          status: 'pending',
          bank_status: link.status,
          sandbox: link.sandbox,
          recurrent: step === 'parent_init',
          renewal: true,
          defer: false,
        });
        state.pending_payment_id = link.paymentId;
        await charges.save(state);
        done.push({
          installation_id: row.installation_id,
          step,
          status: link.status || 'pending',
          paymentUrl: link.paymentUrl,
          orderId,
          paymentId: link.paymentId,
        });
        continue;
      }
      const charged = await bank.charge({
        amount,
        orderId,
        description: `Продление ${row.tariff_id}`,
        customerKey: row.installation_id,
        rebillId: state.rebill_id,
      });
      await ledger.add({
        order_id: orderId,
        payment_id: charged.paymentId,
        installation_id: row.installation_id,
        tariff_id: row.tariff_id,
        amount,
        status: 'pending',
        bank_status: charged.status,
        sandbox: charged.sandbox,
        recurrent: true,
        renewal: true,
        defer: false,
      });
      const applied = await applyBankStatus({
        jobs,
        ledger,
        charges,
        notice: {
          OrderId: orderId,
          PaymentId: charged.paymentId,
          Status: charged.status,
          RebillId: charged.rebillId || state.rebill_id,
        },
      });
      done.push({
        installation_id: row.installation_id,
        step,
        status: applied.status,
        paymentId: charged.paymentId,
        orderId,
      });
    } catch (err) {
      if (err.code === 'tbank_declined' || err.code === 'no_rebill') {
        state.attempts = Number(state.attempts || 0) + 1;
        state.pending_payment_id = null;
        await charges.save(state);
        done.push({ installation_id: row.installation_id, step, status: 'failed' });
        continue;
      }
      done.push({ installation_id: row.installation_id, step, status: err.code || 'blocked' });
    }
  }
  return done;
}
