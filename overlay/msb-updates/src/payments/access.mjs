// Запуск тарифа. Кнопка записывает намерение. Срок начинается, когда бот установлен или включается снова.
// Оплата до готовности сервера не открывается. Проверка: tests/grant.test.mjs.

import { randomBytes } from 'node:crypto';
import { noticesPath, readNotices } from '../jobs/clock.mjs';
import { addDays, billedMonths, DAY_MS } from '../jobs/term.mjs';
import { writeJsonAtomic } from '../util.mjs';
import { createPaymentLedger } from './ledger.mjs';
import { createTbank } from './tbank.mjs';

function coded(status, code) {
  return Object.assign(new Error(code), { code, status });
}

function bankOf(ctx) {
  return ctx.bank || createTbank(ctx.config?.tbank || {});
}

function ledgerOf(ctx) {
  return ctx.ledger || createPaymentLedger(ctx.config.dataDir);
}

async function ready(ctx, installationId) {
  if (!ctx.clients?.getInstallation) return false;
  const rec = await ctx.clients.getInstallation(installationId);
  return rec?.bot_installed === true;
}

async function rememberSubscription(ctx, installationId, tariffId, periodEnd) {
  if (!ctx.config?.dataDir && !ctx.dataDir) return;
  const dir = ctx.dataDir || ctx.config.dataDir;
  const existing = await readNotices(dir);
  const mark = `${tariffId}|${periodEnd}`;
  const key = `${installationId}:subscription:${mark}`;
  if (existing.some((item) => `${item.installation_id}:${item.kind}:${item.mark}` === key)) return;
  existing.push({
    installation_id: installationId,
    kind: 'subscription',
    mark,
    tariff_id: tariffId,
    period_end: periodEnd,
    at: new Date().toISOString(),
  });
  await writeJsonAtomic(noticesPath(dir), existing);
}

async function activate(ctx, installationId, tariffId, periodEnd, source) {
  const job = await ctx.jobs.enqueue({
    type: 'tariff_activate',
    installation_id: installationId,
    source: source === 'manual' ? 'manual' : 'auto',
    payload: { tariff_id: tariffId, period_end: periodEnd },
  });
  await ctx.jobs.complete(job.id);
  await rememberSubscription(ctx, installationId, tariffId, periodEnd);
  return { status: 'active', tariffId, periodEnd };
}

async function openPay(ctx, { installationId, tariffId, months, days, renewal, accessFrom }) {
  const bank = bankOf(ctx);
  if (!bank.configured) throw coded(503, 'tbank_off');
  const numbers = await ctx.jobs.readNumbers();
  const price = numbers.tariffs?.[tariffId]?.price_month;
  if (!price || !months) throw coded(400, 'zero_months');
  const orderId = `g${randomBytes(12).toString('hex')}`.slice(0, 36);
  const link = await bank.init({
    amount: price * months * 100,
    orderId,
    description: `Тариф ${tariffId}`,
    customerKey: installationId,
    recurrent: false,
  });
  await ledgerOf(ctx).add({
    order_id: orderId,
    payment_id: link.paymentId,
    installation_id: installationId,
    tariff_id: tariffId,
    amount: price * months * 100,
    status: 'pending',
    bank_status: link.status,
    sandbox: link.sandbox,
    recurrent: false,
    defer: !renewal,
    renewal: renewal === true,
    days,
    access_from: accessFrom || '',
  });
  return link;
}

// При старом формате права известны только установка и тариф. Сохраняем право,
// если в журнале остаётся хотя бы одна подходящая подтверждённая оплата.
export async function revokeRefundedGrant(grants, ledger, grant) {
  if (grant?.status !== 'waiting' || !grant.pay || !grant.paid) return false;
  if (grant.payment_order_id) {
    const row = await ledger.byOrder(grant.payment_order_id);
    if (row?.status !== 'refunded') return false;
  } else {
    const rows = await ledger.forInstallation(grant.installation_id);
    const payments = rows.filter(row => row.defer && !row.renewal && !row.period_end && !row.access_from
      && row.tariff_id === grant.tariff_id && (row.status === 'confirmed' || row.status === 'refunded'));
    if (!payments.length || payments.some(row => row.status === 'confirmed')) return false;
  }
  await grants.save({ ...grant, paid: false, status: 'refunded' });
  return true;
}

export async function fulfillGrant(ctx, installationId, at) {
  const grant = await ctx.grants.get(installationId);
  if (!grant || grant.status === 'active' || grant.status === 'refunded') return null;
  if (grant.pay && grant.paid && await revokeRefundedGrant(ctx.grants, ledgerOf(ctx), grant)) return null;
  const start = at instanceof Date ? at : new Date(at);
  let months = grant.months || 1;
  let days = grant.days || 30;
  let end = new Date(start.getTime() + days * DAY_MS);
  if (grant.term === 'until') {
    end = new Date(grant.until);
    if (end.getTime() <= start.getTime()) throw coded(400, 'past');
    months = billedMonths(start, end);
    days = Math.ceil((end.getTime() - start.getTime()) / DAY_MS);
  }
  if (grant.pay && !grant.paid) {
    if (!months) throw coded(400, 'zero_months');
    const link = await openPay(ctx, {
      installationId,
      tariffId: grant.tariff_id,
      months,
      days,
      renewal: false,
      accessFrom: start.toISOString(),
    });
    grant.status = 'awaiting_payment';
    grant.access_from = start.toISOString();
    grant.days = days;
    await ctx.grants.save(grant);
    return { status: 'awaiting_payment', paymentUrl: link.paymentUrl, months, tariffId: grant.tariff_id, periodEnd: '' };
  }
  const periodEnd = grant.term === 'until' ? end.toISOString() : addDays(start, days);
  const started = await activate(ctx, installationId, grant.tariff_id, periodEnd, grant.source);
  grant.status = 'active';
  await ctx.grants.save(grant);
  return started;
}

export async function acceptGrant(ctx, body) {
  const installationId = String(body.installation_id || '');
  const tariffId = String(body.tariff_id || '');
  if (!installationId) throw coded(400, 'no_installation');
  const numbers = await ctx.jobs.readNumbers();
  if (!numbers.tariffs?.[tariffId]) throw coded(400, 'unknown_tariff');
  const term = body.term === 'extend' || body.term === 'until' ? body.term : 'month';
  const grant = {
    installation_id: installationId,
    tariff_id: tariffId,
    term,
    until: term === 'until' ? String(body.until || '') : '',
    pay: body.pay === true,
    paid: false,
    days: 30,
    months: 1,
    status: 'waiting',
    source: 'manual',
  };
  if (term === 'until' && Number.isNaN(new Date(grant.until).getTime())) throw coded(400, 'bad_date');
  const sub = await ctx.jobs.subscription(installationId);
  const alive = sub?.period_end && new Date(sub.period_end).getTime() > Date.now();
  if (term === 'extend' && alive) {
    const periodEnd = addDays(sub.period_end, 30);
    if (!grant.pay) return activate(ctx, installationId, tariffId, periodEnd, 'manual');
    const link = await openPay(ctx, {
      installationId, tariffId, months: 1, days: 30, renewal: true, accessFrom: '',
    });
    return { status: 'awaiting_payment', paymentUrl: link.paymentUrl, months: 1, tariffId, periodEnd: '' };
  }
  await ctx.grants.save(grant);
  if (!(await ready(ctx, installationId))) {
    return { status: 'waiting', tariffId, periodEnd: '' };
  }
  return fulfillGrant(ctx, installationId, new Date());
}

export async function settleReady(ctx) {
  return fulfillGrant(ctx, ctx.installationId, ctx.at || new Date());
}
