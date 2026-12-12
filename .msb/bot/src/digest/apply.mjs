/**
 * Доставка пакета тем ботом, который владеет чатом.
 * Основной бот чужую тему не создаёт: он только кладёт пакет в inbox адресата.
 * Проверки переноса: [digest-board](../../tests/digest-board.test.mjs).
 */
import { loadState } from '../state.mjs';
import { botId } from '../paths.mjs';
import { appendTopicTranscript } from '../telegram/topic-native.mjs';
import { createDialogueTopic } from '../telegram/topic-provision.mjs';
import { topicsActive } from '../sessions/topic.mjs';
import { applyInbox, applyQueuedHandoff, enqueueHandoff, writeArrival as saveArrival, writeThreadContext } from './handoff.mjs';

export function handoffDeps(api, adminId, env = process.env) {
  return {
    async createTopic(name, handoff) {
      const { state } = await loadState(env);
      if (!topicsActive(state) || !state.privateTopics?.chatId) return null;
      return createDialogueTopic(api, state.privateTopics.chatId, { name, handoff, transcriptPending: true });
    },
    async writeExisting(threadId, text) {
      await appendTopicTranscript(threadId, text, 'Контекст перенесён. Исходная сессия не изменялась.', env);
      await writeThreadContext(threadId, text, env);
    },
    async writeArrival(text) {
      await saveArrival(text, env);
    },
    async send(threadId, text) {
      const { state } = await loadState(env);
      const chatId = state.privateTopics?.chatId || adminId;
      if (!chatId) return;
      const extra = threadId > 1 ? { message_thread_id: threadId } : {};
      await api.sendMessage(chatId, text, { ...extra, link_preview_options: { is_disabled: true } });
    },
  };
}

export async function applyIncoming(api, adminId, env = process.env) {
  return applyInbox(env, handoffDeps(api, adminId, env));
}

export async function deliverHere(pkg, api, adminId, env = process.env) {
  const queued = await enqueueHandoff(botId(env), pkg, env);
  try {
    // null means the scheduler has already completed this entry.
    const id = await applyQueuedHandoff(queued.deliveryId + '.json', handoffDeps(api, adminId, env), env);
    return id !== false;
  } catch {
    return false; // The scheduler will resume the saved entry.
  }
}
