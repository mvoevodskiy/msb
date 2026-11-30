// Тот же приём обращения, что у Telegram-поддержки, но ответ уходит в Max.
// Клиентский бот этот токен не получает. Проверка: tests/max-channel.test.mjs.

import { startMaxChannel, maxSend } from '../channels/max.mjs';
import { receiveSupportText } from '../portal/support-ingress.mjs';
import { supportReply } from './support.mjs';

export function createMaxSupport(deps) {
  const token = deps.config.maxBotToken;
  if (!token) return null;
  let channel;

  async function reply(userId, code, created) {
    await maxSend({ token, userId, text: supportReply(code, created) });
  }

  return {
    async send(row) {
      try {
        await maxSend({ token, userId: row.tg_user_id, text: row.payload?.text });
        return { ok: true };
      } catch (err) {
        if (err?.code === 'max_unreachable') {
          throw Object.assign(new Error('outcome unknown'), { code: 'OUTCOME_UNKNOWN' });
        }
        throw err;
      }
    },
    async start() {
      channel = startMaxChannel({
        token,
        onMessage: async (message) => {
          try {
            const result = await receiveSupportText({
              tickets: deps.tickets,
              access: deps.access,
              clients: deps.clients,
              from: {
                id: message.userId,
                username: message.username,
                first_name: message.name,
              },
              text: message.text,
              source: 'max',
            });
            await reply(message.userId, result.code, result.created);
          } catch {
            await reply(message.userId, 'failed', false).catch(() => {});
          }
        },
      });
      const me = await channel.ready;
      console.log(`[max] support ${me.username || me.userId}`);
      return me;
    },
    stop() { channel?.stop(); },
  };
}
