// Уведомление владельцу Портала (не клиенту): пустое хранилище авторизаций, сбой доставки и т.п.
// Чат и тема — OWNER_ALERT_CHAT_ID и OWNER_ALERT_THREAD_ID, бот — TG_CRM_BOT. Без чата — молчит.
// Один и тот же key повторяется не чаще раза в repeatMs. Секреты в текст не передавать.
// Проверка: tests/agent-auth-flow.test.mjs.

export function createOwnerAlert({ token = '', chatId = '', threadId = '', fetchImpl = fetch, repeatMs = 6 * 3600 * 1000, now = () => Date.now() } = {}) {
  const last = new Map();
  return async function alertOwner(key, text) {
    if (!token || !chatId) return { status: 'skipped' };
    const at = now();
    if (last.has(key) && at - last.get(key) < repeatMs) return { status: 'duplicate' };
    last.set(key, at);
    const body = { chat_id: chatId, text: String(text || '').slice(0, 3500) };
    if (threadId) body.message_thread_id = Number(threadId);
    try {
      const response = await fetchImpl('https://api.telegram.org/bot' + token + '/sendMessage', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      return { status: response.ok ? 'sent' : 'failed' };
    } catch {
      return { status: 'failed' };
    }
  };
}
