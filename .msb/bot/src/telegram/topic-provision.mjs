/**
 * Configure private topics and provision one at a time, including the first pair.
 * [Menu](./topic-menu.mjs) and [name form](./forms/topic-name.mjs) use this Bot API adapter.
 * [Registry](../sessions/topic.mjs) owns reservations and persisted bindings.
 * [Checks](../../tests/topic-sessions.test.mjs).
 */
import { loadState, updateState, NO_STATE_WRITE } from '../state.mjs';
import { bindTopicPending, dropTopicPending, isPrivateTopicChat, openTopicRows, reserveTopicCreate, topicsActive } from '../sessions/topic.mjs';
import { singleRequestSignal } from './presentation-api.mjs';
import { writeTopicHandoff } from './topic-native.mjs';

let setupFailedAt = 0;

async function rememberTopic(chatId, threadId, fields) {
  let handoff = '';
  let bound = false;
  await updateState(state => {
    if (!isPrivateTopicChat(state, chatId)) return NO_STATE_WRITE;
    const result = bindTopicPending(state, threadId, fields.name);
    bound = result.ok;
    handoff = result.handoff || '';
    return bound ? state : NO_STATE_WRITE;
  });
  if (bound && handoff) await writeTopicHandoff(threadId, handoff);
  return bound;
}

export function topicCreateError(error) {
  if (error?.message === 'uncertain') {
    return 'Telegram мог создать тему. Открой её и отправь /topicbind ' + (error.nameHint || 'название');
  }
  if (error?.message === 'pending') return 'Сначала привяжи предыдущую тему командой /topicbind.';
  if (error?.message === 'setup_pending') return 'Сначала заверши предыдущее создание через /sessions.';
  const status = error?.error_code;
  return 'Не удалось создать тему' + (status ? ` (код ${status})` : '') + '.';
}

export async function createDialogueTopic(api, chatId, fields, { reuseName = false, firstSetup = false } = {}) {
  let reservation = 'inactive';
  let request = fields;
  let existing;
  await updateState(state => {
    if (firstSetup) {
      if (!isPrivateTopicChat(state, chatId)) return NO_STATE_WRITE;
      request = state.privateTopics.firstTopicSetup?.[0];
      if (!request) {
        reservation = 'complete';
        return NO_STATE_WRITE;
      }
    }
    if (reuseName && isPrivateTopicChat(state, chatId)) {
      const name = request.name.toLowerCase();
      existing = openTopicRows(state.privateTopics).find(row => row.name.normalize('NFC').toLowerCase() === name);
      if (existing) return NO_STATE_WRITE;
    }
    reservation = reserveTopicCreate(state, chatId, request, firstSetup);
    return reservation === 'reserved' ? state : NO_STATE_WRITE;
  });
  if (existing) return existing.threadId;
  if (reservation === 'complete') return undefined;
  if (reservation === 'pending') throw new Error('pending');
  if (reservation === 'setup_pending') throw new Error('setup_pending');
  if (reservation !== 'reserved') throw new Error('topic_id');
  let topic;
  try {
    topic = firstSetup
      ? await api.createForumTopic(chatId, request.name, {}, singleRequestSignal(AbortSignal.timeout(15_000)))
      : await api.createForumTopic(chatId, request.name);
  } catch (error) {
    if (error?.error_code >= 400 && error.error_code < 500) {
      await updateState(state => dropTopicPending(state, request.name) ? state : NO_STATE_WRITE);
      throw error;
    }
    const uncertain = new Error('uncertain');
    uncertain.nameHint = request.name;
    throw uncertain;
  }
  const threadId = topic?.message_thread_id;
  if (!await rememberTopic(chatId, threadId, request)) {
    const uncertain = new Error('uncertain');
    uncertain.nameHint = request.name;
    throw uncertain;
  }
  return threadId;
}

export async function continueFirstTopicSetup(api, chatId) {
  const { state } = await loadState();
  if (!isPrivateTopicChat(state, chatId) || !state.privateTopics.firstTopicSetup) return undefined;
  if (!(await ensureControlTopic(api, chatId))?.ready) throw new Error('topic_settings');
  const options = { firstSetup: true };
  const threadId = await createDialogueTopic(api, chatId, undefined, options);
  return threadId ? await createDialogueTopic(api, chatId, undefined, options) || threadId : undefined;
}

export async function ensureControlTopic(api, chatId) {
  const { state } = await loadState();
  if (!topicsActive(state)) return null;
  if (state.privateTopics?.chatId != null && !isPrivateTopicChat(state, chatId)) return null;
  if (state.privateTopics?.ready && state.privateTopics.chatId === chatId) return state.privateTopics;
  if (Date.now() - setupFailedAt < 60_000) return state.privateTopics || null;
  try {
    const me = await api.getMe();
    await api.raw.setMySettings({
      has_topics_enabled: true,
      allows_users_to_create_topics: false,
      has_topic_sidebar: true,
    });
    const saved = await updateState(current => {
      if (!topicsActive(current)) return NO_STATE_WRITE;
      if (current.privateTopics?.chatId != null && !isPrivateTopicChat(current, chatId)) return NO_STATE_WRITE;
      current.privateTopics = {
        ...(current.privateTopics || {}),
        chatId, username: me.username || '', ready: true, topics: current.privateTopics?.topics || {},
      };
      return current;
    });
    return saved.privateTopics;
  } catch (error) {
    setupFailedAt = Date.now();
    console.error('[msb/bot] topics setup failed:', error.message);
    return null;
  }
}
