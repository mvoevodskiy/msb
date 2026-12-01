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
  CONTROL_TOPIC_NAME, bindTopicPending, clearTopicSession, commandOf, detachToGeneral,
  dropTopicPending, isManagementCommand, isOwnerPrivate, isPrivateTopicChat, messageThread, openTopicsPage,
  reserveTopicCreate, sessionTopicName, topicForSession, topicRow, topicsActive,
} from '../sessions/topic.mjs';
import { nativeSessionPresent, readTopicTranscriptTail, writeTopicHandoff } from './topic-native.mjs';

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
  const status = error?.error_code;
  return 'Не удалось создать тему' + (status ? ` (код ${status})` : '') + '.';
}

export async function createDialogueTopic(api, chatId, fields) {
  let reservation = 'inactive';
  await updateState(state => {
    reservation = reserveTopicCreate(state, chatId, fields);
    return reservation === 'reserved' ? state : NO_STATE_WRITE;
  });
  if (reservation === 'pending') throw new Error('pending');
  if (reservation !== 'reserved') throw new Error('topic_id');
  let topic;
  try {
    topic = await api.createForumTopic(chatId, fields.name);
  } catch (error) {
    if (error?.error_code >= 400 && error.error_code < 500) {
      await updateState(state => dropTopicPending(state, fields.name) ? state : NO_STATE_WRITE);
      throw error;
    }
    const uncertain = new Error('uncertain');
    uncertain.nameHint = fields.name;
    throw uncertain;
  }
  const threadId = topic?.message_thread_id;
  if (!await rememberTopic(chatId, threadId, fields)) {
    const uncertain = new Error('uncertain');
    uncertain.nameHint = fields.name;
    throw uncertain;
  }
  return threadId;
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
    await api.raw.editGeneralForumTopic({ chat_id: chatId, name: CONTROL_TOPIC_NAME });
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

function topicsKeyboard(profile, page) {
  const view = openTopicsPage(profile, page);
  const keyboard = [];
  for (const row of view.rows) {
    const link = topicLink(profile, row.threadId);
    const open = link
      ? { text: link.text, url: link.url }
      : { text: row.name, callback_data: 'topicopen:' + row.threadId };
    keyboard.push([open, { text: 'Перенести', callback_data: 'topicmove:' + row.threadId }]);
  }
  if (view.pages > 1) {
    const nav = [];
    if (view.page > 0) nav.push({ text: '«', callback_data: 'topicpage:' + (view.page - 1) });
    if (view.page < view.pages - 1) nav.push({ text: '»', callback_data: 'topicpage:' + (view.page + 1) });
    if (nav.length) keyboard.push(nav);
  }
  return { inline_keyboard: keyboard };
}

async function replyOpenTopics(ctx, profile, page) {
  const view = openTopicsPage(profile, page);
  if (!view.total) return;
  await ctx.reply('Открытые темы. Пустая тема тоже здесь, пока в неё не написали.', {
    reply_markup: topicsKeyboard(profile, page),
  });
}

async function carryTopic(api, ctx, sourceId) {
  const { state } = await loadState();
  const source = topicRow(state, sourceId);
  if (!source) {
    await ctx.reply('Этой темы уже нет.');
    return;
  }
  const tail = await readTopicTranscriptTail(sourceId).catch(() => '');
  if (!tail.trim()) {
    await ctx.reply('В теме «' + source.name + '» ещё нет сохранённого текста. Перенос не открывает исходную сессию.');
    return;
  }
  const name = sessionTopicName({ firstPrompt: source.name + ' продолжение' }, takenNames(state.privateTopics));
  const handoff = 'Контекст из темы «' + source.name + '». Исходная сессия не изменялась.\n\n' + tail;
  const threadId = await createDialogueTopic(api, ctx.chat.id, { name, transcriptPending: true, handoff });
  const link = topicLink((await loadState()).state.privateTopics, threadId);
  await ctx.reply(link
    ? 'Новая тема со справкой: ' + link.url + '. Исходная сессия не открывалась.'
    : 'Новая тема «' + name + '» хранит справку. Исходная сессия не открывалась.');
}

export function topicMiddleware(api, pending) {
  return async (ctx, next) => {
    if (!isOwnerPrivate(ctx)) return next();
    let state;
    try { state = (await loadState()).state; } catch { return next(); }
    if (!topicsActive(state)) return next();
    if (state.privateTopics?.chatId != null && !isPrivateTopicChat(state, ctx.chat.id)) return next();
    await ensureControlTopic(api, ctx.chat.id);
    const thread = messageThread(ctx);
    const data = ctx.callbackQuery?.data || '';
    const text = ctx.message?.text || '';
    if (thread > 1 && (data === 'menu:newtask' || data.startsWith('session:') || isManagementCommand(text))) {
      detachToGeneral(ctx);
    }
    if (data === 'menu:newtask' || commandOf(text) === 'newtask') {
      if (data === 'menu:newtask') await ctx.answerCallbackQuery().catch(() => {});
      const profile = (await loadState()).state.privateTopics;
      const name = sessionTopicName({ firstPrompt: 'Новая сессия' }, takenNames(profile));
      try {
        const threadId = await createDialogueTopic(api, ctx.chat.id, { name, placeholder: true });
        const link = topicLink((await loadState()).state.privateTopics, threadId);
        await ctx.reply(link ? `Новая сессия: ${link.url}` : `Новая сессия «${name}».`);
      } catch (error) {
        await ctx.reply(topicCreateError(error));
      }
      return;
    }
    if (data.startsWith('session:')) {
      await ctx.answerCallbackQuery().catch(() => {});
      try { await openSavedSession(api, ctx, data.slice(8)); }
      catch (error) { await ctx.reply(topicCreateError(error)); }
      return;
    }
    if (data.startsWith('topicpage:')) {
      await ctx.answerCallbackQuery().catch(() => {});
      const profile = (await loadState()).state.privateTopics;
      await replyOpenTopics(ctx, profile, Number(data.slice(9)));
      return;
    }
    if (data.startsWith('topicopen:')) {
      await ctx.answerCallbackQuery().catch(() => {});
      const row = topicRow(state, Number(data.slice(10)));
      await ctx.reply(row ? 'Тема «' + row.name + '».' : 'Этой темы уже нет.');
      return;
    }
    if (data.startsWith('topicmove:')) {
      await ctx.answerCallbackQuery().catch(() => {});
      try { await carryTopic(api, ctx, Number(data.slice(10))); }
      catch (error) { await ctx.reply(topicCreateError(error)); }
      return;
    }
    if (commandOf(text) === 'topicbind' && thread > 1) {
      const name = text.replace(/^\/topicbind(?:@[\w_]+)?\s*/i, '').trim();
      let bound = false;
      let handoff = '';
      await updateState(current => {
        if (!isPrivateTopicChat(current, ctx.chat.id)) return NO_STATE_WRITE;
        const result = bindTopicPending(current, thread, name);
        bound = result.ok;
        handoff = result.handoff || '';
        return bound ? current : NO_STATE_WRITE;
      });
      if (bound && handoff) await writeTopicHandoff(thread, handoff).catch(error => {
        console.error('[msb/bot] topic handoff failed:', error.message);
      });
      await ctx.reply(bound
        ? 'Тема привязана. Можно писать в неё.'
        : 'Название не совпадает с темой, которую бот только что создавал.');
      return;
    }
    if (ctx.message?.forum_topic_created && thread > 1) {
      const created = ctx.message.forum_topic_created.name;
      let handoff = '';
      let bound = false;
      await updateState(current => {
        if (!isPrivateTopicChat(current, ctx.chat.id)) return NO_STATE_WRITE;
        const result = bindTopicPending(current, thread, created);
        bound = result.ok;
        handoff = result.handoff || '';
        return bound ? current : NO_STATE_WRITE;
      });
      if (bound && handoff) await writeTopicHandoff(thread, handoff).catch(() => {});
      return;
    }
    if (commandOf(text) === 'sessions' || data === 'menu:sessions') {
      const profile = (await loadState()).state.privateTopics;
      await replyOpenTopics(ctx, profile, 0);
    }
    if (commandOf(text) === 'clear' && thread > 1) {
      if (!topicRow(state, thread)) {
        await ctx.reply('Эта тема не привязана к сессии.');
        return;
      }
      await updateState(current => isPrivateTopicChat(current, ctx.chat.id) && clearTopicSession(current, thread)
        ? current : NO_STATE_WRITE);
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
      const pendingName = state.privateTopics?.pending?.name;
      await ctx.reply(pendingName
        ? 'Тема не привязана. Если это она, отправь /topicbind ' + pendingName
        : 'Тема не привязана к сессии. Открой /sessions в Управлении.');
      return;
    }
    return next();
  };
}
