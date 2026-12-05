/**
 * Completes one explicit General choice. [Lobby](./topic-route.mjs) owns the
 * pending input and panel, [menu](./topic-menu.mjs) authenticates the callback,
 * [ingress](./bot.mjs) accepts the confirmed copy. [Checks](../../tests/topic-redirect.test.mjs).
 */
import { Context } from 'grammy';
import { loadState, NO_STATE_WRITE, updateState } from '../state.mjs';
import { topicRowForAddress, touchTopicActivity } from '../sessions/topic.mjs';
import {
  claimGeneralPark, closeRoutePanels, discardGeneralPark, forwardParkedToTopic, peekGeneralPark,
  ROUTE_MISSING_TEXT, routeSignal,
} from './topic-route.mjs';

const confirmedTopics = new WeakMap();
export const routedTopicInput = ctx => confirmedTopics.get(ctx);

function routedContext(source, messageId, address, generation) {
  const message = { ...source.message, message_id: messageId, message_thread_id: address.threadId, is_topic_message: true };
  // Route the owner's actual input. A source reply/album doesn't exist in the destination.
  delete message.reply_to_message;
  delete message.external_reply;
  delete message.quote;
  delete message.media_group_id;
  const ctx = new Context({ update_id: source.update.update_id, message }, source.api, source.me);
  confirmedTopics.set(ctx, { address, generation });
  return ctx;
}

async function cleanDelivered(park, api) {
  const { chatId, sourceId } = park;
  const removed = await api.deleteMessage(chatId, sourceId, routeSignal()).catch(() => false);
  if (removed !== true) {
    await closeRoutePanels(park, api, 'Сообщение перенаправлено. Telegram не подтвердил удаление оригинала.');
    return;
  }
  await Promise.all([...park.panels].map(async id => {
    const deleted = await api.deleteMessage(chatId, id, routeSignal()).catch(() => false);
    if (deleted !== true) await api.editMessageReplyMarkup(chatId, id, { reply_markup: { inline_keyboard: [] } }, routeSignal()).catch(() => {});
  }));
}

export async function deliverRoutedPark(ctx, park, threadId, admit) {
  const { api } = ctx;
  const address = { chatId: park.chatId, threadId };
  const row = topicRowForAddress((await loadState()).state, address);
  if (!row) {
    await ctx.reply('Этой темы уже нет.');
    return false;
  }
  if (!claimGeneralPark(park)) {
    await ctx.reply(ROUTE_MISSING_TEXT);
    return false;
  }
  try {
    const placed = await forwardParkedToTopic(api, park.ctx.message, threadId);
    if (!placed.ok && placed.reason !== 'forward_unknown') {
      // A definite rejection can be retried from this exact card if it is still current.
      if (peekGeneralPark(park.chatId) === park) {
        await ctx.reply('Не удалось показать сообщение в теме. Выбери тему ещё раз или открой её и отправь заново.');
      }
      return false;
    }
    // A successful or ambiguous send consumes the choice, even if a second input is now parked.
    discardGeneralPark(park);
    if (!placed.ok || park.panels.has(placed.message.message_id)) {
      await closeRoutePanels(park, api, 'Telegram не подтвердил перенос. Проверь выбранную тему.');
      return false;
    }
    const generation = row.generation ?? 0;
    const matches = state => {
      const current = topicRowForAddress(state, address);
      return current && (current.generation ?? 0) === generation;
    };
    let admitted = false;
    try {
      const { state } = await loadState();
      if (matches(state)) admitted = await admit?.(routedContext(park.ctx, placed.message.message_id, address, generation));
    } catch { /* The forward is visible, but its input was not confirmed by the bot. */ }
    if (!admitted) {
      await closeRoutePanels(park, api, 'Пересылка в теме. Бот не подтвердил обработку сообщения.');
      return false;
    }
    await updateState(state => matches(state) && touchTopicActivity(state, threadId) ? state : NO_STATE_WRITE).catch(() => {});
    await cleanDelivered(park, api);
    return true;
  } finally {
    park.busy = false;
  }
}
