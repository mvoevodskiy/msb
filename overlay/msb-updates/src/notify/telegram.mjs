// Telegram-транспорт. Пишет только в чат, который уже открыл бота.
// Токен в текст ошибки не входит. Проверка: tests/notify.test.mjs.

export function createTelegramTransport({ token = '', contacts, fetchImpl = fetch }) {
  return {
    name: 'telegram',
    async send(event) {
      if (!token) return { status: 'skipped' };
      const contact = await contacts?.get(event.installationId);
      const chat = contact?.telegram_chat_id;
      if (!chat) return { status: 'skipped' };
      const response = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: chat, text: String(event.text || '').slice(0, 3500) }),
      });
      if (!response.ok) return { status: 'failed' };
      return { status: 'sent' };
    },
  };
}
