// Оплата песочницы Т-Банка. Карта не сохраняется. Подтверждение банка включает тариф.
// Предварительный текст оферты и политики юридической силы не имеет и запись песочницы не блокирует. Проверка: tests/tbank.test.mjs.

import { randomBytes } from 'node:crypto';
import { serviceActor } from '../jobs/http.mjs';
import { readNumbers } from '../jobs/numbers.mjs';
import { readBody, readJsonBody, sendJson } from '../util.mjs';
import { applyBankStatus } from './apply.mjs';
import { createPaymentLedger } from './ledger.mjs';
import { createTbank, tbankNoticeOk } from './tbank.mjs';

function bankOf(ctx) {
  return ctx.tbank || createTbank(ctx.config.tbank || {});
}

function ledgerOf(ctx) {
  return ctx.paymentLedger || createPaymentLedger(ctx.config.dataDir);
}

async function readNotice(req) {
  const raw = (await readBody(req)).toString('utf8');
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { /* форма банка */ }
  return Object.fromEntries(new URLSearchParams(raw));
}

export async function handlePayments(req, res, url, ctx) {
  const { pathname } = url;
  if (!pathname.startsWith('/v1/payments/tbank')) return false;
  const bank = bankOf(ctx);
  const ledger = ledgerOf(ctx);

  if (req.method === 'POST' && pathname === '/v1/payments/tbank/notify') {
    const notice = await readNotice(req);
    if (!tbankNoticeOk(notice, ctx.config.tbank?.password || '')) {
      sendJson(res, 401, { error: 'bad_token' });
      return true;
    }
    if (ctx.jobs) await applyBankStatus({ jobs: ctx.jobs, ledger, notice });
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('OK');
    return true;
  }

  if (!serviceActor(ctx, req)) {
    sendJson(res, 401, { error: 'unauthorized' });
    return true;
  }
  if (!bank.configured) {
    sendJson(res, 503, { error: 'tbank_off' });
    return true;
  }

  try {
    if (req.method === 'POST' && pathname === '/v1/payments/tbank/init') {
      const body = await readJsonBody(req);
      const tariffId = String(body.tariff_id || '');
      const installationId = String(body.installation_id || '');
      if (!installationId) {
        sendJson(res, 400, { error: 'no_installation' });
        return true;
      }
      const numbers = await readNumbers(ctx.config.dataDir);
      const price = numbers.tariffs?.[tariffId]?.price_month;
      if (!price) {
        sendJson(res, 400, { error: 'unknown_tariff' });
        return true;
      }
      const orderId = `p${randomBytes(12).toString('hex')}`.slice(0, 36);
      const link = await bank.init({
        amount: price * 100,
        orderId,
        description: `Тариф ${tariffId}`,
        customerKey: installationId,
        recurrent: true,
        successUrl: String(body.success_url || ''),
        failUrl: String(body.fail_url || ''),
      });
      await ledger.add({
        order_id: orderId,
        payment_id: link.paymentId,
        installation_id: installationId,
        tariff_id: tariffId,
        amount: price * 100,
        status: 'pending',
        bank_status: link.status,
        sandbox: link.sandbox,
      });
      sendJson(res, 200, { ...link, orderId });
      return true;
    }

    if (req.method === 'POST' && pathname === '/v1/payments/tbank/sync') {
      const body = await readJsonBody(req);
      const rows = await ledger.forInstallation(String(body.installation_id || ''));
      let last = null;
      for (const row of rows) {
        if (!row.payment_id || row.status === 'refunded') continue;
        const state = await bank.state(row.payment_id);
        last = await applyBankStatus({
          jobs: ctx.jobs,
          ledger,
          notice: { OrderId: row.order_id, PaymentId: row.payment_id, Status: state.status },
        });
      }
      const sub = await ctx.jobs.subscription(String(body.installation_id || ''));
      sendJson(res, 200, { status: last?.status || 'none', subscription: sub });
      return true;
    }

    if (req.method === 'POST' && pathname === '/v1/payments/tbank/refund') {
      const body = await readJsonBody(req);
      const rows = await ledger.forInstallation(String(body.installation_id || ''));
      const row = [...rows].reverse().find((item) => item.status === 'confirmed' && item.payment_id);
      if (!row) {
        sendJson(res, 409, { error: 'nothing_to_refund' });
        return true;
      }
      const result = await bank.cancel(row.payment_id);
      const applied = await applyBankStatus({
        jobs: ctx.jobs,
        ledger,
        notice: { OrderId: row.order_id, PaymentId: row.payment_id, Status: result.status || 'REFUNDED' },
      });
      const sub = await ctx.jobs.subscription(String(body.installation_id || ''));
      sendJson(res, 200, { status: applied.status, subscription: sub });
      return true;
    }
  } catch (err) {
    sendJson(res, err.code === 'bad_amount' || err.code === 'unknown_tariff' ? 400 : 502, {
      error: err.code || 'tbank_declined',
      detail: err.detail || '',
    });
    return true;
  }
  return false;
}
