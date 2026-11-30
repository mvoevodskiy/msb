// Канал Max только для разговора Портала с клиентом. Клиентским ботам не отдаётся.
// Токен в текст ошибки не попадает. Длинный опрос забирает сообщение и сразу отвечает.
// Проверка: tests/max-channel.test.mjs. Ответы поддержки: src/bot/max-support.mjs.

import { existsSync, readFileSync } from 'node:fs';
import https from 'node:https';
import tls from 'node:tls';

const API = 'https://platform-api2.max.ru';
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

function requestText(url, { method, headers, body }) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method, headers, ca: bankCa() }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function coded(code) {
  return Object.assign(new Error(code), { code });
}

export async function maxCall({ token, method = 'GET', path, query, body, fetchImpl = fetch } = {}) {
  if (!token || !path) throw coded('max_token_missing');
  const url = new URL(path, API);
  for (const [key, value] of Object.entries(query || {})) {
    if (value != null && value !== '') url.searchParams.set(key, String(value));
  }
  const payload = body ? JSON.stringify(body) : '';
  const headers = {
    Authorization: String(token),
    ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
  };
  let response;
  let text = '';
  try {
    if (fetchImpl === fetch) {
      const posted = await requestText(url, { method, headers, body: payload });
      response = { ok: posted.status >= 200 && posted.status < 300, status: posted.status };
      text = posted.text;
    } else {
      response = await fetchImpl(url, { method, headers, ...(payload ? { body: payload } : {}) });
      text = await response.text?.().catch(() => '') || '';
    }
  } catch {
    throw coded('max_unreachable');
  }
  let json = null;
  if (text) {
    try { json = JSON.parse(text); } catch { json = null; }
  }
  if (response.status === 401) throw coded('max_token_rejected');
  if (!response.ok) throw coded('max_failed');
  return json;
}

export async function maxMe({ token, fetchImpl } = {}) {
  const me = await maxCall({ token, path: '/me', fetchImpl });
  const userId = Number(me?.user_id);
  if (!Number.isSafeInteger(userId) || userId <= 0) throw coded('max_failed');
  return { userId, name: String(me.name || me.first_name || ''), username: String(me.username || '') };
}

export function maxIncoming(update, botUserId) {
  if (update?.update_type !== 'message_created') return null;
  const sender = update.message?.sender;
  const text = String(update.message?.body?.text || '').trim();
  const userId = Number(sender?.user_id);
  if (!text || sender?.is_bot) return null;
  if (!Number.isSafeInteger(userId) || userId <= 0) return null;
  if (botUserId && userId === Number(botUserId)) return null;
  return {
    userId,
    username: String(sender.username || ''),
    name: String(sender.name || sender.first_name || ''),
    text,
  };
}

export async function maxSend({ token, userId, text, fetchImpl } = {}) {
  const message = String(text || '').trim();
  if (!message) throw coded('max_empty');
  const id = Number(userId);
  if (!Number.isSafeInteger(id) || id <= 0) throw coded('max_failed');
  return maxCall({
    token,
    method: 'POST',
    path: '/messages',
    query: { user_id: id },
    body: { text: message.slice(0, 4000) },
    fetchImpl,
  });
}

export async function maxPoll({ token, marker, timeout = 25, fetchImpl } = {}) {
  const query = { timeout, types: 'message_created' };
  if (marker != null && marker !== '') query.marker = marker;
  const packet = await maxCall({ token, path: '/updates', query, fetchImpl });
  return {
    marker: packet?.marker == null ? marker : packet.marker,
    updates: Array.isArray(packet?.updates) ? packet.updates : [],
  };
}

export function startMaxChannel({ token, onMessage, fetchImpl, timeout = 25 } = {}) {
  let stopped = false;
  const ready = (async () => {
    const me = await maxMe({ token, fetchImpl });
    loop(me).catch(() => {});
    return me;
  })();

  async function loop(me) {
    let marker;
    while (!stopped) {
      let packet;
      try {
        packet = await maxPoll({ token, marker, timeout, fetchImpl });
      } catch (err) {
        if (stopped || err.code === 'max_token_rejected') return;
        await new Promise((resolve) => setTimeout(resolve, 1000));
        continue;
      }
      if (packet.marker != null) marker = packet.marker;
      for (const update of packet.updates) {
        if (stopped) return;
        const incoming = maxIncoming(update, me.userId);
        if (!incoming) continue;
        await onMessage?.(incoming);
      }
    }
  }

  return {
    stop() { stopped = true; },
    ready,
  };
}
