// Канал VK для клиентского бота: ключ сообщества, длинный опрос, ответ в тот же диалог.
// Личный ключ пользователя сюда не входит. Ключ и ключ опроса в текст ошибки не попадают.
// Проверка: tests/vk-channel.test.mjs.

import { randomInt } from 'node:crypto';

const API = 'https://api.vk.com/method/';
const VERSION = '5.199';

function coded(code) {
  return Object.assign(new Error(code), { code });
}

export async function vkCall({ token, method, params = {}, fetchImpl = fetch } = {}) {
  if (!token || !method) throw coded('vk_token_missing');
  const body = new URLSearchParams({ v: VERSION, access_token: String(token) });
  for (const [key, value] of Object.entries(params)) {
    if (value != null && value !== '') body.set(key, String(value));
  }
  let response;
  try {
    response = await fetchImpl(`${API}${method}`, { method: 'POST', body });
  } catch {
    throw coded('vk_unreachable');
  }
  let json;
  try {
    json = await response.json();
  } catch {
    throw coded('vk_unreachable');
  }
  if (!response.ok || json?.error) {
    const vkCode = Number(json?.error?.error_code) || 0;
    const err = coded(vkCode === 5 ? 'vk_token_rejected' : 'vk_failed');
    err.vkCode = vkCode;
    throw err;
  }
  return json.response;
}

export async function vkCommunity({ token, fetchImpl } = {}) {
  const response = await vkCall({ token, method: 'groups.getById', fetchImpl });
  const row = response?.groups?.[0] || response?.[0];
  const id = Number(row?.id);
  if (!Number.isSafeInteger(id) || id <= 0) throw coded('vk_not_community');
  return { id, name: String(row.name || '') };
}

export async function vkLongPollServer({ token, groupId, fetchImpl } = {}) {
  const response = await vkCall({
    token,
    method: 'messages.getLongPollServer',
    params: { group_id: groupId },
    fetchImpl,
  });
  if (!response?.server || !response?.key || response.ts == null) throw coded('vk_failed');
  return { server: String(response.server), key: String(response.key), ts: String(response.ts) };
}

export async function vkPoll({ server, key, ts, wait = 25, fetchImpl = fetch } = {}) {
  const url = `https://${server}?act=a_check&key=${encodeURIComponent(key)}&ts=${encodeURIComponent(ts)}&wait=${wait}`;
  let response;
  try {
    response = await fetchImpl(url);
  } catch {
    throw coded('vk_unreachable');
  }
  let json;
  try {
    json = await response.json();
  } catch {
    throw coded('vk_unreachable');
  }
  return {
    ts: json.ts == null ? String(ts) : String(json.ts),
    updates: Array.isArray(json.updates) ? json.updates : [],
    failed: Number(json.failed) || 0,
  };
}

export function vkIncoming(update) {
  if (update?.type !== 'message_new') return null;
  const message = update.object?.message;
  if (!message || Number(message.out) === 1) return null;
  const text = String(message.text || '').trim();
  const peerId = Number(message.peer_id);
  if (!text || !Number.isSafeInteger(peerId) || peerId <= 0) return null;
  return {
    peerId,
    fromId: Number(message.from_id) || 0,
    text,
    conversationMessageId: Number(message.conversation_message_id) || 0,
  };
}

export async function vkSend({ token, peerId, text, randomId, fetchImpl } = {}) {
  const message = String(text || '').trim();
  if (!message) throw coded('vk_empty');
  const id = Number.isSafeInteger(randomId) ? randomId : randomInt(1, 2_147_483_647);
  return vkCall({
    token,
    method: 'messages.send',
    params: { peer_id: peerId, message: message.slice(0, 4000), random_id: id },
    fetchImpl,
  });
}

export function startVkChannel({ token, onMessage, fetchImpl, wait = 25 } = {}) {
  let stopped = false;
  const done = (async () => {
    const community = await vkCommunity({ token, fetchImpl });
    let session = await vkLongPollServer({ token, groupId: community.id, fetchImpl });
    while (!stopped) {
      const packet = await vkPoll({ ...session, wait, fetchImpl });
      if (packet.failed === 1 && packet.ts) {
        session = { ...session, ts: packet.ts };
        continue;
      }
      if (packet.failed === 2 || packet.failed === 3) {
        session = await vkLongPollServer({ token, groupId: community.id, fetchImpl });
        continue;
      }
      session = { ...session, ts: packet.ts };
      for (const update of packet.updates) {
        if (stopped) return community;
        const incoming = vkIncoming(update);
        if (!incoming) continue;
        await onMessage?.({ ...incoming, groupId: community.id });
      }
    }
    return community;
  })();
  return {
    stop() { stopped = true; },
    done,
  };
}
