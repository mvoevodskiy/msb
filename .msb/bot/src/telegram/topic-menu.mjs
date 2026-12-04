/**
 * Owner-only topic routing. The naming form replies in the thread where it
 * started. General routes ordinary messages before the first binding;
 * after that it hosts management and algorithmic lobby routing for misplaced
 * ingress. [Name form](./forms/topic-name.mjs), [provision](./topic-provision.mjs),
 * [menu](./screens/topics.mjs), [lobby park](./topic-route.mjs),
 * [registry](../sessions/topic.mjs), [checks](../../tests/topic-sessions.test.mjs).
 */
import { loadState, updateState, NO_STATE_WRITE } from '../state.mjs';
import { cliSessionEntries } from '../sessions/scope.mjs';
import { resolveSessionReference } from '../sessions/callback-key.mjs';
import {
  bindTopicPending, clearTopicSession, commandOf, detachToGeneral,
  isManagementCommand, isOwnerPrivate, isPrivateTopicChat, messageThread, openTopicRows,
  sessionTopicName, topicForSession, topicRow, topicsActive, touchTopicActivity,
} from '../sessions/topic.mjs';
import { nativeSessionPresent, readTopicTranscriptTail, writeTopicHandoff } from './topic-native.mjs';
import { createDialogueTopic, ensureControlTopic, topicCreateError } from './topic-provision.mjs';
import { askTopicName, consumeTopicName, finishFirstTopicSetup, TOPIC_NAME_INPUT } from './forms/topic-name.mjs';
import { sessionsScreen } from './screens/sessions.mjs';
import { openTopicsScreen, topicLink } from './screens/topics.mjs';
import {
  attachTopicThread, clearGeneralPark, forwardParkedToTopic, isGeneralDialogueIngress, openRouteCard,
  openRouteMoreScreen, parkGeneralIngress, peekGeneralPark, ROUTE_EXPIRED_TEXT, ROUTE_FORM_HINT,
  ROUTE_MISSING_TEXT, takeGeneralPark,
} from './topic-route.mjs';

function takenNames(profile) {
  return Object.values(profile?.topics || {}).map(row => row?.name).filter(Boolean);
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

async function deliverRoutedPark(ctx, threadId, admit) {
  const row = topicRow((await loadState()).state, threadId);
  if (!row) {
    await ctx.reply('Этой темы уже нет.');
    return false;
  }
  const taken = takeGeneralPark(ctx.chat.id);
  if (!taken.ok) {
    await ctx.reply(taken.reason === 'expired' ? ROUTE_EXPIRED_TEXT : ROUTE_MISSING_TEXT);
    return false;
  }
  const parkedMessage = taken.park.ctx.message;
  const placed = await forwardParkedToTopic(ctx.api, parkedMessage, threadId);
  if (!placed.ok) {
    parkGeneralIngress(taken.park.ctx);
    await ctx.reply('Не удалось показать сообщение в теме. Выбери тему ещё раз или открой её и отправь заново.');
    const card = openRouteCard((await loadState()).state.privateTopics);
    await ctx.reply(card.text, { reply_markup: card.keyboard });
    return false;
  }
  if (!attachTopicThread(parkedMessage, threadId)) {
    await ctx.reply(ROUTE_MISSING_TEXT);
    return false;
  }
  await updateState(current => {
    if (!isPrivateTopicChat(current, ctx.chat.id)) return NO_STATE_WRITE;
    return touchTopicActivity(current, threadId) ? current : NO_STATE_WRITE;
  });
  const link = topicLink((await loadState()).state.privateTopics, threadId);
  await ctx.reply(link
    ? `Перенесено в «${row.name}». Открыть: ${link.url}`
    : `Перенесено в «${row.name}».`);
  if (typeof admit === 'function') await admit(taken.park.ctx);
  return true;
}

export function topicMiddleware(api, pending, hooks = {}) {
  return async (ctx, next) => {
    if (!isOwnerPrivate(ctx)) return next();
    let state;
    try { state = (await loadState()).state; } catch { return next(); }
    if (!topicsActive(state)) return next();
    if (state.privateTopics?.chatId != null && !isPrivateTopicChat(state, ctx.chat.id)) return next();
    const hasTopics = openTopicRows(state.privateTopics).length > 0;
    if (hasTopics && !state.privateTopics.ready) await ensureControlTopic(api, ctx.chat.id);
    const thread = messageThread(ctx);
    const data = ctx.callbackQuery?.data || '';
    const text = ctx.message?.text || '';
    if (data === 'topics:continue') {
      await ctx.answerCallbackQuery().catch(() => {});
      await finishFirstTopicSetup(api, ctx, thread);
      return;
    }
    if (data === 'menu:newtask' || commandOf(text) === 'newtask') {
      const target = /^\/newtask@(\w+)/i.exec(text)?.[1];
      if (target && target.toLowerCase() !== ctx.me?.username?.toLowerCase()) return next();
      if (data === 'menu:newtask') await ctx.answerCallbackQuery().catch(() => {});
      await askTopicName(ctx, pending, state, thread);
      return;
    }
    if (await consumeTopicName(api, ctx, pending, thread, {
      afterCreate: async (createdId) => {
        if (!peekGeneralPark(ctx.chat.id) || !Number.isSafeInteger(createdId)) return false;
        await deliverRoutedPark(ctx, createdId, hooks.admit);
        return true;
      },
    })) return;
    if (thread > 1 && (data === 'topics:archive' || data === 'menu:sessions' || data.startsWith('session:') || isManagementCommand(text))) {
      detachToGeneral(ctx);
    }
    if (data === 'topics:archive') {
      await ctx.answerCallbackQuery().catch(() => {});
      const view = await sessionsScreen(state, process.env, 0, { fromMenu: false });
      await ctx.reply(view.text, { parse_mode: 'HTML', reply_markup: view.keyboard,
        ...(view.disablePreview ? { link_preview_options: { is_disabled: true } } : {}) });
      return;
    }
    if (data.startsWith('session:')) {
      await ctx.answerCallbackQuery().catch(() => {});
      try {
        await ensureControlTopic(api, ctx.chat.id);
        await openSavedSession(api, ctx, data.slice(8));
      }
      catch (error) { await ctx.reply(topicCreateError(error)); }
      return;
    }
    if (data.startsWith('topicpage:')) {
      await ctx.answerCallbackQuery().catch(() => {});
      const { state: latest } = await loadState();
      const view = openTopicsScreen(latest, { page: Number(data.slice('topicpage:'.length)) });
      if (view) await ctx.reply(view.text, { reply_markup: view.keyboard });
      return;
    }
    if (data === 'topics:route-more' || data.startsWith('topics:route-more:')) {
      await ctx.answerCallbackQuery().catch(() => {});
      if (!peekGeneralPark(ctx.chat.id)) {
        await ctx.reply(ROUTE_MISSING_TEXT);
        return;
      }
      const page = data === 'topics:route-more' ? 0 : Number(data.slice('topics:route-more:'.length));
      const { state: latest } = await loadState();
      const view = openRouteMoreScreen(latest.privateTopics, { page });
      await ctx.reply(view.text, { reply_markup: view.keyboard });
      return;
    }
    if (data.startsWith('topicroute:')) {
      await ctx.answerCallbackQuery().catch(() => {});
      const threadId = Number(data.slice('topicroute:'.length));
      if (!Number.isSafeInteger(threadId) || threadId <= 1) {
        await ctx.reply(ROUTE_MISSING_TEXT);
        return;
      }
      await deliverRoutedPark(ctx, threadId, hooks.admit);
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
      const { state: latest } = await loadState();
      const view = openTopicsScreen(latest);
      if (view) {
        if (data === 'menu:sessions') await ctx.answerCallbackQuery().catch(() => {});
        await ctx.reply(view.text, { reply_markup: view.keyboard });
        return;
      }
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
    if (hasTopics && commandOf(text) === 'compact' && thread <= 1) {
      await ctx.reply('Сжатие выполняется в теме диалога.');
      return;
    }
    const form = pending.get(ctx.chat.id);
    if (thread <= 1 && text && form && form !== TOPIC_NAME_INPUT) return next();
    if (hasTopics && thread <= 1 && isGeneralDialogueIngress(ctx.message)) {
      if (form === TOPIC_NAME_INPUT) {
        await ctx.reply(ROUTE_FORM_HINT);
        return;
      }
      parkGeneralIngress(ctx);
      const card = openRouteCard((await loadState()).state.privateTopics);
      await ctx.reply(card.text, { reply_markup: card.keyboard });
      return;
    }
    if (thread > 1 && ctx.message && !ctx.message.forum_topic_created && topicRow(state, thread)) {
      await updateState(current => {
        if (!isPrivateTopicChat(current, ctx.chat.id)) return NO_STATE_WRITE;
        return touchTopicActivity(current, thread) ? current : NO_STATE_WRITE;
      });
      clearGeneralPark(ctx.chat.id);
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
