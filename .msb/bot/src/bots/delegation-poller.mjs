/**
 * Background loop for [delegation](./delegation.mjs): asks the owner, runs approved
 * tasks as background turns of this bot, posts results to the origin topic.
 */
import { runAgentTurn } from '../agent/turn.mjs';
import { pollDelegations } from './delegation.mjs';

export const POLL_MS = 15_000;

export function startDelegationPoller({ api, adminId, interval = POLL_MS, env = process.env } = {}) {
  if (!api || !adminId) return { stop() {} };
  let busy = false;
  const send = async ({ text, keyboard, origin }) => {
    const chatId = origin?.chatId || adminId;
    const thread = origin?.threadId && origin.threadId > 1 ? { message_thread_id: origin.threadId } : {};
    await api.sendMessage(chatId, text.slice(0, 4000), { parse_mode: 'HTML', ...thread, ...(keyboard ? { reply_markup: keyboard } : {}) })
      .catch(() => api.sendMessage(chatId, text.replace(/<[^>]+>/g, '').slice(0, 4000), { ...thread, ...(keyboard ? { reply_markup: keyboard } : {}) }));
  };
  const runTurn = prompt => runAgentTurn({ prompt, autonomy: true, isAutoTurn: true, env });
  const tick = async () => {
    if (busy) return;
    busy = true;
    try { await pollDelegations({ send, runTurn, env }); }
    catch (error) { console.error('[msb/delegation] poll:', error?.message || error); }
    finally { busy = false; }
  };
  const timer = setInterval(tick, interval);
  timer.unref?.();
  return { stop() { clearInterval(timer); } };
}
