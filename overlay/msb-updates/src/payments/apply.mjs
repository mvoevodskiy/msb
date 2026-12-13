// Статус банка включает или снимает тариф тем же заданием, что и ручное включение.
// Первая оплата с отложенным сроком ждёт готовности бота. Продление двигает уже начатый срок.
// Проверка: tests/tbank.test.mjs.

import { addDays } from '../jobs/term.mjs';
import { revokeRefundedGrant } from './access.mjs';
import { releaseRefunded } from './provision.mjs';

const applying = new Map();

// notify и sync могут прийти одновременно по одной строке ledger: применяем по очереди.
export function applyBankStatus(args) {
  const key = String(args?.notice?.OrderId || args?.notice?.PaymentId || '');
  if (!key) return applyBankStatusNow(args);
  const prev = applying.get(key) || Promise.resolve();
  const run = prev.then(() => applyBankStatusNow(args), () => applyBankStatusNow(args));
  const tail = run.then(() => undefined, () => undefined);
  applying.set(key, tail);
  tail.then(() => { if (applying.get(key) === tail) applying.delete(key); });
  return run;
}

const PAID = new Set(['CONFIRMED']);
const FAILED = new Set(['REJECTED', 'AUTH_FAIL', 'DEADLINE_EXPIRED']);
const REFUNDED = new Set(['REFUNDED', 'REVERSED', 'CANCELED']);
const PARTIAL = new Set(['PARTIAL_REFUNDED']);

const PERIOD_MS = 30 * 24 * 60 * 60 * 1000;

async function activateNow(jobs, installationId, tariffId, periodEnd) {
  const job = await jobs.enqueue({
    type: 'tariff_activate',
    installation_id: installationId,
    source: 'auto',
    payload: { tariff_id: tariffId, period_end: periodEnd },
  });
  await jobs.complete(job.id);
}

function rememberCharge(charges, state, row, notice, paymentId) {
  state.attempts = 0;
  state.pending_payment_id = null;
  state.paid_payment_id = paymentId || row.payment_id;
  const incoming = String(row.payment_id || paymentId || '');
  const blocked = state.rebill_forgotten === true && (!incoming || incoming === String(state.forgotten_payment_id || ''));
  if (blocked) return charges.save(state);
  if (row.recurrent === true && notice?.RebillId) {
    state.rebill_id = String(notice.RebillId);
    state.auto_renew = true;
    state.bound_payment_id = incoming || null;
    state.rebill_forgotten = false;
    state.forgotten_payment_id = null;
  } else if (row.recurrent === false) {
    state.auto_renew = false;
    state.rebill_id = null;
  } else if (notice?.RebillId) {
    state.rebill_id = String(notice.RebillId);
    state.bound_payment_id = incoming || state.bound_payment_id;
  }
  return charges.save(state);
}

async function applyBankStatusNow({ jobs, ledger, charges = null, grants = null, clients = null, pools = null, notice }) {
  const orderId = String(notice?.OrderId || '');
  const paymentId = String(notice?.PaymentId || '');
  const row = (orderId && await ledger.byOrder(orderId)) || (paymentId && await ledger.byPayment(paymentId));
  if (!row) return { applied: false, reason: 'unknown_order' };
  const status = String(notice?.Status || '');
  const previous = row.status;
  if (paymentId) row.payment_id = paymentId;
  row.bank_status = status;
  if (PAID.has(status) && row.status !== 'confirmed' && row.status !== 'refunded') {
    const current = await jobs.subscription(row.installation_id);
    const base = current?.period_end ? new Date(current.period_end).getTime() : Date.now();
    let periodEnd = '';
    if (row.renewal) {
      periodEnd = new Date(base + PERIOD_MS).toISOString();
      await activateNow(jobs, row.installation_id, row.tariff_id, periodEnd);
    } else if (row.defer) {
      const installed = clients && (await clients.getInstallation(row.installation_id))?.bot_installed === true;
      const start = row.access_from || (installed ? new Date().toISOString() : '');
      const grant = grants ? await grants.get(row.installation_id) || {
        installation_id: row.installation_id,
        tariff_id: row.tariff_id,
        term: 'month',
        days: row.days || 30,
        months: 1,
        source: 'auto',
      } : null;
      if (grant) {
        grant.payment_order_id = row.order_id;
        grant.paid = true;
        grant.pay = true;
        grant.tariff_id = row.tariff_id;
        grant.days = row.days || 30;
      }
      if (start) {
        periodEnd = addDays(start, row.days || 30);
        await activateNow(jobs, row.installation_id, row.tariff_id, periodEnd);
        if (grant) grant.status = 'active';
      } else if (grant) {
        grant.status = 'waiting';
      }
      if (grant) await grants.save(grant);
    } else {
      periodEnd = new Date(base + PERIOD_MS).toISOString();
      await activateNow(jobs, row.installation_id, row.tariff_id, periodEnd);
    }
    row.status = 'confirmed';
    row.period_end = periodEnd;
    if (charges) {
      const state = await charges.get(row.installation_id);
      await rememberCharge(charges, state, row, notice, paymentId);
    }
  } else if (FAILED.has(status) && row.status !== 'failed') {
    row.status = 'failed';
    if (charges) {
      const state = await charges.get(row.installation_id);
      state.attempts = Number(state.attempts || 0) + 1;
      state.pending_payment_id = null;
      await charges.save(state);
    }
  } else if (PARTIAL.has(status)) {
    if (notice?.refunded != null) row.refunded = Number(notice.refunded);
    if (row.amount && Number(row.refunded || 0) >= Number(row.amount)) {
      await jobs.clearTariff(row.installation_id);
      row.status = 'refunded';
    }
  } else if (REFUNDED.has(status) && row.status !== 'refunded') {
    await jobs.clearTariff(row.installation_id);
    row.status = 'refunded';
    if (row.amount) row.refunded = Number(row.amount);
  }
  const refundedNow = row.status === 'refunded' && previous !== 'refunded';
  await ledger.save(row);
  if (refundedNow && row.defer && clients) {
    await releaseRefunded({ clients, pools }, row.installation_id);
  }
  if (row.defer && row.status === 'refunded' && grants) {
    await revokeRefundedGrant(grants, ledger, await grants.get(row.installation_id));
  }
  return { applied: true, status: row.status, installationId: row.installation_id };
}
