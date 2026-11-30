/**
 * Owner-only topic provisioning. Settings commands issued inside a dialogue
 * are delivered in General («Управление»). A saved session becomes a topic
 * only when it is chosen there. [Registry](../sessions/topic.mjs),
 * [native file](./topic-native.mjs). [Checks](../../tests/topic-sessions.test.mjs).
 */
import { loadState, updateState, NO_STATE_WRITE } from '../state.mjs';
import { cliSessionEntries } from '../sessions/scope.mjs';
import { resolveSessionReference } from '../sessions/callback-key.mjs';
import {
  CONTROL_TOPIC_NAME, clearTopicSession, commandOf, detachToGeneral, isManagementCommand,
  isOwnerPrivate, messageThread, sessionTopicName, topicForSession, topicRow, topicsActive,
} from '../sessions/topic.mjs';
import { nativeSessionPresent } from './topic-native.mjs';

const CONTROL_HINT = 'Это управление. Диалог идёт в теме.\n/newtask — новая сессия, /sessions — прежние.';
let setupFailedAt = 0;

export function topicLink(profile, threadId) {
  const name = profile?.topics?.[threadId]?.name;
  if (!name || !/^[A-Za-z0-9_]+$/.test(profile?.username || '')) return null;
  return { text: name, url: `https://t.me/${profile.username}/${threadId}` };
}

function takenNames(profile) {
  return Object.values(profile?.topics || {}).map(row => row?.name).filter(Boolean);
}

async function rememberTopic(chatId, threadId, fields) {
  await updateState(state => {
    if (!topicsActive(state)) return NO_STATE_WRITE;
    const profile = state.privateTopics ||= { chatId, topics: {} };
    if (profile.chatId && profile.chatId !== chatId) return NO_STATE_WRITE;
    profile.chatId = chatId;
    profile.topics ||= {};
    profile.topics[threadId] = fields;
    return state;
  });
}

export async function ensureControlTopic(api, chatId) {
  const { state } = await loadState();
  if (!topicsActive(state)) return null;
  if (state.privateTopics?.ready && state.privateTopics.chatId === chatId) return state.privateTopics;
  if (Date.now() - setupFailedAt < 60_000) return state.privateTopics || null;
  try {
    const me = await api.getMe();
    await api.raw.setMySettings({
      has_topics_enabled: true,
      allows_users_to_create_topics: false,
      has_topic_sidebar: true,
    });
    await api.raw.editGeneralForumTopic({ chat_id: chatId, name: CONTROL_TOPIC_NAME });
    const saved = await updateState(current => {
      if (!topicsActive(current)) return NO_STATE_WRITE;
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

export async function createDialogueTopic(api, chatId, fields) {
  const topic = await api.createForumTopic(chatId, fields.name);
  const threadId = topic.message_thread_id;
  if (!Number.isSafeInteger(threadId) || threadId <= 1) throw new Error('topic_id');
  await rememberTopic(chatId, threadId, fields);
  return threadId;
}

async function openSavedSession(api, ctx, reference) {
  const { state } = await loadState();
  const entries = cliSessionEntries(state);
  const id = resolveSessionReference(reference, entries.map(row => row.id));
  const matches = entries.filter(row => row.id === id);
  if (matches.length !== 1) {
    await ctx.reply('Эта сессия больше не в списке.');
    return;
  }
  const chosen = matches[0];
  const existing = topicForSession(state, chosen.id);
  if (existing) {
    const link = topicLink(state.privateTopics, existing.threadId);
    await ctx.reply(link ? `Эта сессия уже открыта: ${link.url}` : `Эта сессия уже открыта в теме «${existing.row.name}».`);
    return;
  }
  const present = await nativeSessionPresent(chosen.id, chosen.providerId);
  const name = sessionTopicName(chosen, takenNames(state.privateTopics));
  const threadId = await createDialogueTopic(api, ctx.chat.id, {
    name,
    ...(present ? { sessionId: chosen.id, providerId: chosen.providerId, project: chosen.project ?? null } : { transcriptPending: true }),
  });
  const link = topicLink((await loadState()).state.privateTopics, threadId);
  const where = link ? link.url : `«${name}»`;
  await ctx.reply(present
    ? `Тема ${where} продолжает эту сессию.`
    : `Нативной сессии уже нет. Тема ${where} хранит текст и начнёт новую, когда туда напишешь.`);
}

export function topicMiddleware(api, pending) {
  return async (ctx, next) => {
    if (!isOwnerPrivate(ctx)) return next();
    let state;
    try { state = (await loadState()).state; } catch { return next(); }
    if (!topicsActive(state)) return next();
    await ensureControlTopic(api, ctx.chat.id);
    const thread = messageThread(ctx);
    const data = ctx.callbackQuery?.data || '';
    const text = ctx.message?.text || '';
    if (thread > 1 && (data === 'menu:newtask' || data.startsWith('session:') || isManagementCommand(text))) {
      detachToGeneral(ctx);
    }
    if (data === 'menu:newtask' || commandOf(text) === 'newtask') {
      await ctx.answerCallbackQuery().catch(() => {});
      const profile = (await loadState()).state.privateTopics;
      const name = sessionTopicName({ firstPrompt: 'Новая сессия' }, takenNames(profile));
      try {
        const threadId = await createDialogueTopic(api, ctx.chat.id, { name, placeholder: true });
        const link = topicLink((await loadState()).state.privateTopics, threadId);
        await ctx.reply(link ? `Новая сессия: ${link.url}` : `Новая сессия «${name}».`);
      } catch (error) {
        await ctx.reply('Не удалось создать тему' + (error.error_code ? ` (код ${error.error_code})` : '') + '.');
      }
      return;
    }
    if (data.startsWith('session:')) {
      await ctx.answerCallbackQuery().catch(() => {});
      try { await openSavedSession(api, ctx, data.slice(8)); }
      catch (error) { await ctx.reply('Не удалось открыть сессию темой' + (error.error_code ? ` (код ${error.error_code})` : '') + '.'); }
      return;
    }
    if (commandOf(text) === 'clear' && thread > 1) {
      if (!topicRow(state, thread)) {
        await ctx.reply('Эта тема не привязана к сессии.');
        return;
      }
      await updateState(current => clearTopicSession(current, thread) ? current : NO_STATE_WRITE);
      await ctx.reply('Контекст этой темы сброшен.');
      return;
    }
    if (commandOf(text) === 'compact' && thread <= 1) {
      await ctx.reply('Сжатие выполняется в теме диалога.');
      return;
    }
    if (thread <= 1 && text && pending?.read(ctx.chat.id)?.kind) return next();
    if (thread <= 1 && ctx.message && !text.startsWith('/') && !ctx.message.forum_topic_created
        && (text || ctx.message.voice || ctx.message.audio || ctx.message.video_note || ctx.message.photo || ctx.message.document)) {
      await ctx.reply(CONTROL_HINT);
      return;
    }
    if (thread > 1 && ctx.message && !ctx.message.forum_topic_created && !topicRow(state, thread) && !text.startsWith('/')) {
      await ctx.reply('Тема не привязана к сессии. Открой /sessions в Управлении.');
      return;
    }
    return next();
  };
}
