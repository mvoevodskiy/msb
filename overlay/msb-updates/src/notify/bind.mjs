// Привязка заявки к чату. Ссылка с /start несёт номер установки.
// Имя само по себе адресом не становится. Проверка: tests/notify.test.mjs.

export async function bindStart(contacts, update) {
  const message = update?.message;
  const chat = message?.chat?.id;
  const text = String(message?.text || '');
  const match = text.match(/^\/start(?:@\w+)?\s+(\S+)/);
  if (!chat || !match) return { bound: false };
  const installationId = match[1].slice(0, 80);
  if (!/^[\w-]+$/.test(installationId)) return { bound: false };
  // Заявку, уже привязанную к другому чату, чужая ссылка не перехватывает.
  const existing = typeof contacts.get === 'function' ? await contacts.get(installationId) : null;
  if (existing?.telegram_chat_id && String(existing.telegram_chat_id) !== String(chat)) {
    return { bound: false, reason: 'taken', installationId };
  }
  await contacts.save({ installation_id: installationId, telegram_chat_id: chat });
  return { bound: true, chatId: chat, installationId };
}

export async function acceptCrmUpdate({ token, contacts, update, fetchImpl = fetch }) {
  const result = await bindStart(contacts, update);
  const chat = update?.message?.chat?.id;
  if (!token || !chat) return result;
  const text = result.bound
    ? 'Заявка привязана. Сюда придут предупреждения об оплате.'
    : 'Откройте ссылку со страницы оплаты, чтобы привязать заявку.';
  await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: chat, text }),
  }).catch(() => {});
  return result;
}
