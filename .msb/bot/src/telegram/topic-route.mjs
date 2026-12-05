/**
 * Algorithmic lobby routing for private topics: park a General ingress and ask
 * which bound topic should receive it. No model involvement.
 * [Menu](./topic-menu.mjs) owns Telegram callbacks; [delivery](./topic-delivery.mjs)
 * admits the confirmed copy. [Checks](../../tests/topic-redirect.test.mjs).
 */
import { clipUtf16 } from '../history/clip.mjs';
import { messageThread, routeTopicPicks } from '../sessions/topic.mjs';
import { singleRequestSignal } from './presentation-api.mjs';

export const ROUTE_PARK_TTL_MS = 15 * 60 * 1000;
export const ROUTE_PICK_LIMIT = 5;
export const ROUTE_CARD_TEXT = 'Куда отправить это сообщение?';
export const ROUTE_EXPIRED_TEXT = 'Время выбора вышло. Отправь сообщение из нужной темы.';
export const ROUTE_MISSING_TEXT = 'Сообщение уже не ждёт выбора. Отправь его из нужной темы.';
export const ROUTE_FORM_HINT = 'Сейчас задаётся название темы. Ответь там, где начался запрос, либо отмени и напиши снова.';
export const ROUTE_NEW_CALLBACK = 'topics:route-new';
const MORE_CARD_TEXT = 'Другие темы. Выбери, куда отправить сообщение.';
const EMPTY_MORE_CARD_TEXT = 'Других тем нет. Создай новую или выбери из карточки выше.';
const EMPTY_KEYBOARD = { inline_keyboard: [] };

const parks = new Map();
const validId = id => Number.isSafeInteger(id) && id > 0;
export const routeSignal = () => singleRequestSignal(AbortSignal.timeout(15_000));

function buttonLabel(name) {
  return clipUtf16(String(name || 'Тема'), 64);
}

/**
 * Place the parked General message into the chosen topic via Bot API forward.
 * Telegram does not let a bot relocate a user message as a native topic post;
 * forward keeps the original author in the topic timeline.
 */
export async function forwardParkedToTopic(api, message, threadId) {
  const chatId = message?.chat?.id;
  const messageId = message?.message_id;
  if (!api?.forwardMessage || !validId(chatId) || !validId(messageId)) {
    return { ok: false, reason: 'bad_message' };
  }
  if (!Number.isSafeInteger(threadId) || threadId <= 1) return { ok: false, reason: 'bad_topic' };
  try {
    const sent = await api.forwardMessage(chatId, chatId, messageId, { message_thread_id: threadId }, routeSignal());
    if (!validId(sent?.message_id) || sent.message_id === messageId ||
        (sent.chat?.id != null && sent.chat.id !== chatId) ||
        (sent.message_thread_id != null && sent.message_thread_id !== threadId)) {
      return { ok: false, reason: 'forward_unknown' };
    }
    return { ok: true, message: sent };
  } catch (error) {
    const code = error?.error_code;
    return { ok: false, reason: Number.isInteger(code) && code >= 400 && code < 500 ? 'forward_rejected' : 'forward_unknown' };
  }
}

export function isGeneralDialogueIngress(message) {
  if (!message || message.forum_topic_created) return false;
  const text = message.text || '';
  if (text.startsWith('/')) return false;
  return Boolean(text || message.caption || message.voice || message.audio || message.video
    || message.video_note || message.photo || message.document || message.animation
    || message.sticker);
}

export function parkGeneralIngress(ctx, now = Date.now()) {
  const chatId = ctx?.chat?.id;
  const sourceId = ctx?.message?.message_id;
  if (!validId(chatId) || !validId(sourceId)) return null;
  const previous = parks.get(chatId);
  if (previous?.sourceId === sourceId) return null;
  const park = { ctx, chatId, sourceId, at: now, panels: new Set(), busy: false, morePanel: null, openingMore: false };
  parks.set(chatId, park);
  return { park, previous };
}

export function peekGeneralPark(chatId, now = Date.now()) {
  const park = parks.get(chatId);
  if (!park) return null;
  if (now - park.at > ROUTE_PARK_TTL_MS) {
    parks.delete(chatId);
    return null;
  }
  return park;
}

export function clearGeneralPark(chatId) {
  return parks.delete(chatId);
}

export function routeParkForCallback(ctx) {
  const park = peekGeneralPark(ctx.chat.id);
  return park && messageThread(ctx) === 1 && park.ctx.from.id === ctx.from.id &&
    park.panels.has(ctx.callbackQuery?.message?.message_id) ? park : null;
}

export function isOldRouteNewCallback(ctx) {
  return ctx.callbackQuery?.data === 'menu:newtask' &&
    [ROUTE_CARD_TEXT, MORE_CARD_TEXT, EMPTY_MORE_CARD_TEXT].includes(ctx.callbackQuery.message?.text);
}

export function claimGeneralPark(park) {
  if (peekGeneralPark(park.chatId) !== park || park.busy) return false;
  park.busy = true;
  return true;
}

export function discardGeneralPark(park) {
  if (parks.get(park.chatId) === park) parks.delete(park.chatId);
}

export function closeRoutePanels(park, api, text) {
  if (!park) return Promise.resolve();
  return Promise.all([...park.panels].map(id => text
    ? api.editMessageText(park.chatId, id, text, { reply_markup: EMPTY_KEYBOARD }, routeSignal()).catch(() => {})
    : api.editMessageReplyMarkup(park.chatId, id, { reply_markup: EMPTY_KEYBOARD }, routeSignal()).catch(() => {})));
}

export async function showRoutePanel(ctx, park, view, { more = false } = {}) {
  if (peekGeneralPark(park.chatId) !== park || park.busy) return;
  const options = { reply_markup: view.keyboard };
  if (more && park.morePanel) {
    await ctx.api.editMessageText(park.chatId, park.morePanel, view.text, options, routeSignal()).catch(() => {});
    return;
  }
  if (more && park.openingMore) return;
  if (more) park.openingMore = true;
  try {
    const message = await ctx.reply(view.text, options, routeSignal());
    const id = message?.message_id;
    if (!validId(id) || id === park.sourceId) return;
    if (peekGeneralPark(park.chatId) !== park || park.busy) {
      await ctx.api.editMessageReplyMarkup(park.chatId, id, { reply_markup: EMPTY_KEYBOARD }, routeSignal()).catch(() => {});
      return;
    }
    park.panels.add(id);
    if (more) park.morePanel = id;
  } finally {
    if (more) park.openingMore = false;
  }
}

export function routeTopicsKeyboard(picks, { hasMore = false } = {}) {
  const rows = [];
  if (picks[0]) {
    rows.push([{ text: buttonLabel(picks[0].name), callback_data: 'topicroute:' + picks[0].threadId }]);
  }
  for (let index = 1; index < picks.length; index += 2) {
    const row = [{ text: buttonLabel(picks[index].name), callback_data: 'topicroute:' + picks[index].threadId }];
    if (picks[index + 1]) {
      row.push({ text: buttonLabel(picks[index + 1].name), callback_data: 'topicroute:' + picks[index + 1].threadId });
    }
    rows.push(row);
  }
  const actions = [];
  if (hasMore) actions.push({ text: 'Другие темы', callback_data: 'topics:route-more' });
  actions.push({ text: 'Новая тема', callback_data: ROUTE_NEW_CALLBACK });
  rows.push(actions);
  return { inline_keyboard: rows };
}

export function openRouteCard(profile) {
  const { picks, total } = routeTopicPicks(profile, ROUTE_PICK_LIMIT);
  return {
    text: ROUTE_CARD_TEXT,
    keyboard: routeTopicsKeyboard(picks, { hasMore: total > picks.length }),
    picks,
    total,
  };
}

export function openRouteMoreScreen(profile, { page = 0 } = {}) {
  const { ranked } = routeTopicPicks(profile, ROUTE_PICK_LIMIT);
  const rest = ranked.slice(ROUTE_PICK_LIMIT);
  const size = 8;
  const pages = Math.max(1, Math.ceil(rest.length / size));
  const current = Math.max(0, Math.min(Number.isFinite(page) ? Math.trunc(page) : 0, pages - 1));
  const rows = rest.slice(current * size, current * size + size);
  const keyboard = rows.map(row => [{
    text: buttonLabel(row.name),
    callback_data: 'topicroute:' + row.threadId,
  }]);
  if (pages > 1) {
    const nav = [];
    if (current > 0) nav.push({ text: '«', callback_data: 'topics:route-more:' + (current - 1) });
    if (current < pages - 1) nav.push({ text: '»', callback_data: 'topics:route-more:' + (current + 1) });
    if (nav.length) keyboard.push(nav);
  }
  keyboard.push([{ text: 'Новая тема', callback_data: ROUTE_NEW_CALLBACK }]);
  return {
    text: rest.length ? MORE_CARD_TEXT : EMPTY_MORE_CARD_TEXT,
    keyboard: { inline_keyboard: keyboard },
    page: current,
    pages,
    total: rest.length,
  };
}

/** Test helper: drop in-memory parks between cases. */
export function resetGeneralParks() {
  parks.clear();
}
