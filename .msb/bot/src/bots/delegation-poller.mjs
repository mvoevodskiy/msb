/**
 * Background loop for [delegation](./delegation.mjs): asks the owner, runs an approved
 * task in a NEW dialogue topic of this bot (one topic = one session), named after the
 * task, bound to its project when this bot has it, with the task as the first message.
 * Without dialogue topics the task runs as a background turn and the owner is told so.
 * Results go to the sender's topic.
 */
import { runAgentTurn } from '../agent/turn.mjs';
import { loadState } from '../state.mjs';
import { topicsActive } from '../sessions/topic.mjs';
import { createDialogueTopic } from '../telegram/topic-provision.mjs';
import { resolveProjectDirectory } from '../projects/paths.mjs';
import { delegationTopicName, pollDelegations } from './delegation.mjs';

export const POLL_MS = 15_000;
export const NO_TOPICS_NOTE = 'Темы беседы у этого бота не включены — задача выполнена в общей беседе.';

/** Run one approved task; deps are injectable for tests. */
export async function runDelegatedTask(prompt, record, { api, env = process.env, run = runAgentTurn, state: given,
  createTopic = createDialogueTopic, projectExists = name => resolveProjectDirectory(name, env).then(() => true, () => false) } = {}) {
  const state = given || (await loadState(env)).state;
  const chatId = state?.privateTopics?.chatId;
  if (api && topicsActive(state) && Number.isSafeInteger(chatId) && chatId > 0) {
    try {
      const project = record.project && await projectExists(record.project) ? record.project : null;
      const threadId = await createTopic(api, chatId, { name: delegationTopicName(record), project });
      if (Number.isSafeInteger(threadId) && threadId > 1) {
        await api.sendMessage(chatId, prompt.slice(0, 4000), { message_thread_id: threadId }).catch(() => {});
        const out = await run({ prompt, telegramTopic: { chatId, threadId }, env });
        return { ...out, topic: { chatId, threadId } };
      }
    } catch (error) {
      console.error('[msb/delegation] topic:', error?.message || error);
    }
  }
  const out = await run({ prompt, autonomy: true, isAutoTurn: true, env });
  return { ...out, note: NO_TOPICS_NOTE };
}

export function startDelegationPoller({ api, adminId, interval = POLL_MS, env = process.env } = {}) {
  if (!api || !adminId) return { stop() {} };
  let busy = false;
  const send = async ({ text, keyboard, origin }) => {
    const chatId = origin?.chatId || adminId;
    const thread = origin?.threadId && origin.threadId > 1 ? { message_thread_id: origin.threadId } : {};
    await api.sendMessage(chatId, text.slice(0, 4000), { parse_mode: 'HTML', ...thread, ...(keyboard ? { reply_markup: keyboard } : {}) })
      .catch(() => api.sendMessage(chatId, text.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&').slice(0, 4000), { ...thread, ...(keyboard ? { reply_markup: keyboard } : {}) }));
  };
  const runTurn = (prompt, record) => runDelegatedTask(prompt, record, { api, env });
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
