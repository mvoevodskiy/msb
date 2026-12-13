// Интернет-эквайринг Т-Банка. Номер карты сюда не приходит.
// Первый платёж — Init с Recurrent и CustomerKey. Дальше Charge по RebillId.
// DEMO-терминал остаётся на песочнице. Боевой хост только если терминал не DEMO и песочница выключена.
// Проверка: tests/tbank.test.mjs и tests/charge.test.mjs.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import https from 'node:https';
import tls from 'node:tls';

export function tbankToken(params, password) {
  const fields = { ...params, Password: password };
  const keys = Object.keys(fields).filter((key) => {
    const value = fields[key];
    return key !== 'Token' && value !== undefined && value !== null && typeof value !== 'object';
  }).sort();
  return createHash('sha256').update(keys.map((key) => String(fields[key])).join('')).digest('hex');
}

export function tbankHost(terminalId, sandbox) {
  const demo = String(terminalId || '').endsWith('DEMO');
  return sandbox !== false || demo
    ? 'https://rest-api-test.tinkoff.ru'
    : 'https://securepay.tinkoff.ru';
}

export function tbankEndpoint(terminalId, sandbox) {
  return `${tbankHost(terminalId, sandbox)}/v2/Init`;
}

export function tbankNoticeOk(body, password) {
  const given = String(body?.Token || '');
  if (!given || !password) return false;
  const fields = { ...body };
  delete fields.Token;
  return tbankToken(fields, password) === given;
}

const RUSSIAN_CA = [
  '/etc/ssl/certs/Russian_Trusted_Root_CA.pem',
  '/etc/ssl/certs/Russian_Trusted_Sub_CA.pem',
  '/etc/ssl/certs/Russian_Trusted_Sub_CA_2024.pem',
];

function bankCa() {
  const extra = RUSSIAN_CA.filter((file) => existsSync(file)).map((file) => readFileSync(file));
  if (!extra.length) return undefined;
  return [...tls.rootCertificates, ...extra];
}

function postJson(url, payload, ca) {
  const body = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = https.request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      ca,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

// Онлайн-чек 54-ФЗ. Одна позиция — услуга тарифа, полная оплата. Сумма в копейках.
export function tbankReceipt({ email, amount, name, taxation = 'usn_income', tax = 'none' }) {
  const mail = String(email || '').trim();
  const kopecks = Number(amount);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(mail) || !Number.isInteger(kopecks) || kopecks <= 0) return null;
  return {
    Email: mail,
    Taxation: String(taxation || 'usn_income'),
    Items: [{
      Name: String(name || 'Подписка').slice(0, 128),
      Price: kopecks,
      Quantity: 1,
      Amount: kopecks,
      Tax: String(tax || 'none'),
      PaymentMethod: 'full_payment',
      PaymentObject: 'service',
    }],
  };
}

export function createTbank({ terminalId, password, sandbox = true, fetchImpl = fetch }) {
  return {
    configured: Boolean(terminalId && password),
    async init({ amount, orderId, description, customerKey, recurrent = false, requireUrl = true, successUrl = '', failUrl = '', notificationUrl = '', receipt = null }) {
      if (!terminalId || !password) {
        throw Object.assign(new Error('tbank_off'), { code: 'tbank_off' });
      }
      const kopecks = Number(amount);
      if (!Number.isInteger(kopecks) || kopecks < 100) {
        throw Object.assign(new Error('bad_amount'), { code: 'bad_amount' });
      }
      const payload = {
        TerminalKey: String(terminalId),
        Amount: kopecks,
        OrderId: String(orderId).slice(0, 36),
        Description: String(description || 'Подписка').slice(0, 140),
      };
      if (customerKey) payload.CustomerKey = String(customerKey).slice(0, 36);
      if (recurrent) payload.Recurrent = 'Y';
      if (successUrl) payload.SuccessURL = String(successUrl).slice(0, 250);
      if (failUrl) payload.FailURL = String(failUrl).slice(0, 250);
      if (notificationUrl) payload.NotificationURL = String(notificationUrl).slice(0, 250);
      if (receipt) payload.Receipt = receipt;
      return call('Init', payload, { requireUrl });
    },

    async charge({ amount, orderId, description, customerKey, rebillId }) {
      if (!rebillId) throw Object.assign(new Error('no_rebill'), { code: 'no_rebill' });
      const opened = await this.init({
        amount, orderId, description, customerKey, requireUrl: false,
      });
      const charged = await call('Charge', {
        PaymentId: opened.paymentId,
        RebillId: String(rebillId),
      });
      return { ...charged, paymentId: charged.paymentId || opened.paymentId };
    },

    state(paymentId) {
      return call('GetState', { PaymentId: String(paymentId) });
    },

    cancel(paymentId, amount) {
      const payload = { PaymentId: String(paymentId) };
      if (amount) payload.Amount = Number(amount);
      return call('Cancel', payload);
    },
  };

  async function call(method, payload, { requireUrl = method === 'Init' } = {}) {
    payload.TerminalKey = String(terminalId);
    payload.Token = tbankToken(payload, password);
    const endpoint = `${tbankHost(terminalId, sandbox)}/v2/${method}`;
    let response;
    let raw = '';
    try {
      if (fetchImpl === fetch) {
        const posted = await postJson(endpoint, payload, bankCa());
        response = { ok: posted.status >= 200 && posted.status < 300, status: posted.status };
        raw = posted.text;
      } else {
        response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        raw = await response.text?.() || '';
      }
    } catch (err) {
      const code = err.cause?.code || err.code || '';
      if (code === 'SELF_SIGNED_CERT_IN_CHAIN' || code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE') {
        throw Object.assign(new Error('tbank_ca'), { code: 'tbank_ca' });
      }
      throw Object.assign(new Error('tbank_unreachable'), { code: 'tbank_unreachable' });
    }
    if (response.status === 403) {
      throw Object.assign(new Error('tbank_forbidden'), { code: 'tbank_forbidden' });
    }
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
    if (!response.ok || body.Success === false) {
      const error = Object.assign(new Error('tbank_declined'), { code: 'tbank_declined' });
      error.detail = String(body.Message || body.Details || '').slice(0, 200);
      throw error;
    }
    if (requireUrl && !body.PaymentURL) {
      throw Object.assign(new Error('tbank_declined'), { code: 'tbank_declined' });
    }
    return {
      paymentUrl: body.PaymentURL || '',
      paymentId: String(body.PaymentId || payload.PaymentId || ''),
      rebillId: body.RebillId == null || body.RebillId === '' ? '' : String(body.RebillId),
      status: String(body.Status || ''),
      sandbox: endpoint.includes('rest-api-test'),
    };
  }
}
