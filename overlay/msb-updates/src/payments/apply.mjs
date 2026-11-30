// Статус банка включает или снимает тариф тем же заданием, что и ручное включение.
// Вход: уведомление Т-Банка и журнал. Выход: статус платежа. Проверка: tests/tbank.test.mjs.

const PAID = new Set(['CONFIRMED']);
const FAILED = new Set(['REJECTED', 'AUTH_FAIL', 'DEADLINE_EXPIRED']);
const REFUNDED = new Set(['REFUNDED', 'REVERSED', 'PARTIAL_REFUNDED']);

const PERIOD_MS = 30 * 24 * 60 * 60 * 1000;

export async function applyBankStatus({ jobs, ledger, charges = null, notice }) {
  const orderId = String(notice?.OrderId || '');
  const paymentId = String(notice?.PaymentId || '');
  const row = (orderId && await ledger.byOrder(orderId)) || (paymentId && await ledger.byPayment(paymentId));
  if (!row) return { applied: false, reason: 'unknown_order' };
  const status = String(notice?.Status || '');
  if (paymentId) row.payment_id = paymentId;
  row.bank_status = status;
  if (PAID.has(status) && row.status !== 'confirmed' && row.status !== 'refunded') {
    const current = await jobs.subscription(row.installation_id);
    const base = current?.period_end ? new Date(current.period_end).getTime() : Date.now();
    const periodEnd = new Date(base + PERIOD_MS).toISOString();
    const job = await jobs.enqueue({
      type: 'tariff_activate',
      installation_id: row.installation_id,
      source: 'auto',
      payload: { tariff_id: row.tariff_id, period_end: periodEnd },
    });
    await jobs.complete(job.id);
    row.status = 'confirmed';
    row.period_end = periodEnd;
    if (charges) {
      const state = await charges.get(row.installation_id);
      state.attempts = 0;
      state.pending_payment_id = null;
      state.paid_payment_id = paymentId || row.payment_id;
      if (notice?.RebillId) state.rebill_id = String(notice.RebillId);
      await charges.save(state);
    }
  } else if (FAILED.has(status) && row.status !== 'failed') {
    row.status = 'failed';
    if (charges) {
      const state = await charges.get(row.installation_id);
      state.attempts = Number(state.attempts || 0) + 1;
      state.pending_payment_id = null;
      await charges.save(state);
    }
  } else if (REFUNDED.has(status) && row.status !== 'refunded') {
    await jobs.clearTariff(row.installation_id);
    row.status = 'refunded';
  }
  await ledger.save(row);
  return { applied: true, status: row.status, installationId: row.installation_id };
}
