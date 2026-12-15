// Оплата песочницы Т-Банка. Карта не сохраняется. Подтверждение банка включает тариф.
// Предварительный текст оферты и политики юридической силы не имеет и запись песочницы не блокирует. Проверка: tests/tbank.test.mjs.

import { randomBytes } from 'node:crypto';
import { serviceActor } from '../jobs/http.mjs';
import { readNumbers } from '../jobs/numbers.mjs';
import { readBody, readJsonBody, sendJson } from '../util.mjs';
import { emailOf } from '../notify/contacts.mjs';
import { applyBankStatus } from './apply.mjs';
import {
  acceptBotToken, acceptHostAddress, acceptHostToken, announceHost, hostOffer, installBranch, provisionView, resumePaidInstall, startPaidInstall,
} from './provision.mjs';
import { forgetRebill } from './charge.mjs';
import { createPaymentLedger } from './ledger.mjs';
import { cleanRefCode } from '../pools/ref.mjs';
import { createTbank, tbankNoticeOk, tbankReceipt } from './tbank.mjs';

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

// Заказ не в рублях оплачен вне Т-Банка. Сотрудник подтверждает оплату в CRM:
// Портал записывает подтверждённую строку ledger и запускает ту же ветку установки, что и CONFIRMED банка.
export async function confirmExternal(ctx, body) {
  const installationId = String(body.installation_id || '');
  const tariffId = String(body.tariff_id || '');
  if (!/^site_[a-f0-9]{16}$/.test(installationId)) throw Object.assign(new Error('bad_order'), { status: 400, code: 'bad_order' });
  if (!installBranch(tariffId)) throw Object.assign(new Error('unknown_tariff'), { status: 400, code: 'unknown_tariff' });
  if (!ctx.jobs || !ctx.clients) throw Object.assign(new Error('jobs_off'), { status: 503, code: 'jobs_off' });
  const ledger = ledgerOf(ctx);
  let row = (await ledger.forInstallation(installationId)).find((item) => item.external === true);
  if (!row) {
    const orderId = `x${randomBytes(12).toString('hex')}`.slice(0, 36);
    await ledger.add({
      order_id: orderId,
      payment_id: '',
      installation_id: installationId,
      tariff_id: tariffId,
      amount: 0,
      status: 'pending',
      recurrent: false,
      defer: true,
      renewal: false,
      days: Number(body.days) > 0 ? Number(body.days) : 30,
      external: true,
      currency: String(body.currency || '').slice(0, 3),
      external_amount: Number(body.amount) || 0,
      ...(cleanRefCode(body.reserve_ref) ? { ref: cleanRefCode(body.reserve_ref) } : {}),
    });
    await applyBankStatus({
      jobs: ctx.jobs, ledger, charges: null, grants: ctx.grants, clients: ctx.clients, pools: ctx.pools,
      notice: { OrderId: orderId, Status: 'CONFIRMED' },
    });
    row = await ledger.byOrder(orderId);
  } else if (!row.ref && cleanRefCode(body.reserve_ref)) {
    row = await ledger.save({ ...row, ref: cleanRefCode(body.reserve_ref) });
  }
  // Почта из анкеты нужна заранее: по ней находится сервер, забронированный под email:.
  const contactMail = emailOf(body.contact);
  if (contactMail && ctx.contacts) await ctx.contacts.save({ installation_id: installationId, email: contactMail });
  const started = await startPaidInstall({ ...ctx, row });
  return { status: row.status, provision: (await provisionView(ctx, installationId)) || started };
}

export async function handlePayments(req, res, url, ctx) {
  const { pathname } = url;
  if (!pathname.startsWith('/v1/payments/')) return false;

  if (req.method === 'POST' && pathname === '/v1/payments/host-announce') {
    try {
      const body = await readJsonBody(req);
      sendJson(res, 200, await announceHost({
        ...ctx,
        token: body.token,
        host: body.host,
        sshUser: body.ssh_user,
      }));
    } catch (err) {
      sendJson(res, err.status || 400, { error: err.code || 'bad_bind' });
    }
    return true;
  }

  if (pathname === '/v1/payments/host-offer' || pathname === '/v1/payments/host-address'
    || pathname === '/v1/payments/host-token' || pathname === '/v1/payments/bot-token') {
    if (!serviceActor(ctx, req)) {
      sendJson(res, 401, { error: 'unauthorized' });
      return true;
    }
    try {
      const body = await readJsonBody(req);
      if (pathname === '/v1/payments/host-offer') {
        sendJson(res, 200, await hostOffer({
          ...ctx,
          installationId: body.installation_id,
          publicKey: ctx.publicKey?.() || ctx.publicKey || '',
          publicBaseUrl: ctx.config?.publicBaseUrl || '',
        }));
      } else if (pathname === '/v1/payments/host-address') {
        sendJson(res, 200, await acceptHostAddress({
          ...ctx,
          installationId: body.installation_id,
          host: body.host,
          sshUser: body.ssh_user,
        }));
      } else if (pathname === '/v1/payments/bot-token') {
        sendJson(res, 200, await acceptBotToken({
          ...ctx,
          installationId: body.installation_id,
          token: body.token,
          skip: body.skip === true,
        }));
      } else {
        sendJson(res, 200, await acceptHostToken({
          ...ctx,
          installationId: body.installation_id,
          token: body.token,
        }));
      }
    } catch (err) {
      sendJson(res, err.status || 400, { error: err.code || 'bad_host' });
    }
    return true;
  }

  if (req.method === 'POST' && pathname === '/v1/payments/external-confirm') {
    if (!serviceActor(ctx, req)) {
      sendJson(res, 401, { error: 'unauthorized' });
      return true;
    }
    try {
      sendJson(res, 200, await confirmExternal(ctx, await readJsonBody(req)));
    } catch (err) {
      sendJson(res, err.status || 400, { error: err.code || 'bad_order' });
    }
    return true;
  }

  if (!pathname.startsWith('/v1/payments/tbank')) return false;
  const bank = bankOf(ctx);
  const ledger = ledgerOf(ctx);

  if (req.method === 'POST' && pathname === '/v1/payments/tbank/notify') {
    const notice = await readNotice(req);
    if (!tbankNoticeOk(notice, ctx.config.tbank?.password || '')) {
      sendJson(res, 401, { error: 'bad_token' });
      return true;
    }
    if (!ctx.jobs) {
      // Без очереди заданий статус не применить: банк повторит уведомление.
      sendJson(res, 503, { error: 'jobs_off' });
      return true;
    }
    await applyBankStatus({ jobs: ctx.jobs, ledger, charges: ctx.charges, grants: ctx.grants, clients: ctx.clients, pools: ctx.pools, notice });
    const orderId = String(notice?.OrderId || '');
    const paymentId = String(notice?.PaymentId || '');
    const row = (orderId && await ledger.byOrder(orderId)) || (paymentId && await ledger.byPayment(paymentId));
    if (row) await startPaidInstall({ ...ctx, row });
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('OK');
    return true;
  }

  if (!serviceActor(ctx, req)) {
    sendJson(res, 401, { error: 'unauthorized' });
    return true;
  }

  if (req.method === 'POST' && pathname === '/v1/payments/tbank/unbind') {
    const body = await readJsonBody(req);
    const installationId = String(body.installation_id || '');
    if (!installationId || !ctx.charges) {
      sendJson(res, 400, { error: 'no_installation' });
      return true;
    }
    sendJson(res, 200, await forgetRebill(ctx.charges, installationId));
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
      const recurrent = body.recurrent === true || body.recurrent === false ? body.recurrent === true : true;
      const days = Number(body.days) > 0 ? Number(body.days) : 30;
      const amount = price * Math.max(1, Number(body.months) || 1) * 100;
      const receiptCfg = ctx.config.tbankReceipt;
      const receipt = receiptCfg?.enabled
        ? tbankReceipt({ email: emailOf(body.contact), amount, name: `Тариф ${tariffId}`, taxation: receiptCfg.taxation, tax: receiptCfg.tax })
        : null;
      const link = await bank.init({
        amount,
        ...(receipt ? { receipt } : {}),
        orderId,
        description: `Тариф ${tariffId}`,
        customerKey: installationId,
        recurrent,
        successUrl: String(body.success_url || ''),
        failUrl: String(body.fail_url || ''),
        notificationUrl: ctx.config.publicBaseUrl ? `${ctx.config.publicBaseUrl}/v1/payments/tbank/notify` : '',
      });
      await ledger.add({
        order_id: orderId,
        payment_id: link.paymentId,
        installation_id: installationId,
        tariff_id: tariffId,
        amount: price * Math.max(1, Number(body.months) || 1) * 100,
        status: 'pending',
        bank_status: link.status,
        sandbox: link.sandbox,
        recurrent,
        defer: body.defer === true,
        renewal: body.renewal === true,
        days,
        access_from: String(body.access_from || ''),
        ...(cleanRefCode(body.reserve_ref) ? { ref: cleanRefCode(body.reserve_ref) } : {}),
      });
      const email = emailOf(body.contact);
      if (email && ctx.contacts) await ctx.contacts.save({ installation_id: installationId, email });
      sendJson(res, 200, { ...link, orderId });
      return true;
    }

    if (req.method === 'POST' && pathname === '/v1/payments/tbank/sync') {
      const body = await readJsonBody(req);
      const rows = await ledger.forInstallation(String(body.installation_id || ''));
      let status = 'none';
      for (const row of rows) {
        if (row.status === 'refunded') {
          status = row.status;
          continue;
        }
        if (!row.payment_id) {
          // Внешняя оплата (не рубли) подтверждена сотрудником, банка у неё нет.
          if (row.status === 'confirmed') status = 'confirmed';
          continue;
        }
        const state = await bank.state(row.payment_id);
        const applied = await applyBankStatus({
          jobs: ctx.jobs,
          ledger,
          charges: ctx.charges,
          grants: ctx.grants,
          clients: ctx.clients,
          pools: ctx.pools,
          notice: { OrderId: row.order_id, PaymentId: row.payment_id, Status: state.status, RebillId: state.rebillId },
        });
        status = applied.status || 'none';
      }
      const installationId = String(body.installation_id || '');
      const fresh = await ledger.forInstallation(installationId);
      const paid = [...fresh].reverse().find((item) => item.status === 'confirmed' && item.defer && !item.renewal);
      const started = paid ? await startPaidInstall({ ...ctx, row: paid }) : null;
      if (ctx.clients) await resumePaidInstall({ ...ctx, installationId });
      // Статус после возобновления: ready и ссылка запуска бота с OTT, пока админ не привязан.
      const provision = started ? (await provisionView(ctx, installationId)) || started : null;
      const sub = await ctx.jobs.subscription(installationId);
      sendJson(res, 200, { status, subscription: sub, provision });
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
      const original = Number(row.amount || 0);
      const already = Number(row.refunded || 0);
      const left = original > already ? original - already : 0;
      const requested = body.amount == null || body.amount === '' ? null : Number(body.amount);
      if (requested != null && (!Number.isInteger(requested) || requested < 1)) {
        sendJson(res, 400, { error: 'bad_amount' });
        return true;
      }
      if (requested != null && left && requested > left) {
        sendJson(res, 400, { error: 'amount_too_large' });
        return true;
      }
      const full = requested == null || (left > 0 && requested >= left);
      const part = full ? 0 : requested;
      const result = await bank.cancel(row.payment_id, full ? undefined : part);
      const status = result.status || (full ? 'REFUNDED' : 'PARTIAL_REFUNDED');
      const fullStatus = status === 'REFUNDED' || status === 'REVERSED' || status === 'CANCELED';
      const refunded = fullStatus ? (original || already) : already + part;
      const applied = await applyBankStatus({
        jobs: ctx.jobs,
        ledger,
        grants: ctx.grants,
        notice: {
          OrderId: row.order_id,
          PaymentId: row.payment_id,
          Status: status,
          refunded,
        },
      });
      const sub = await ctx.jobs.subscription(String(body.installation_id || ''));
      sendJson(res, 200, { status: applied.status, refunded, subscription: sub });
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
