/**
 * Algorithmic lobby routing for private topics: park a General ingress and ask
 * which bound topic should receive it. No model involvement.
 * [Menu](./topic-menu.mjs) owns Telegram callbacks; [registry](../sessions/topic.mjs)
 * ranks topics by lastActiveAt. [Checks](../../tests/topic-sessions.test.mjs).
 */
import { clipUtf16 } from '../history/clip.mjs';
import { routeTopicPicks } from '../sessions/topic.mjs';

export const ROUTE_PARK_TTL_MS = 15 * 60 * 1000;
export const ROUTE_PICK_LIMIT = 5;
export const ROUTE_CARD_TEXT = 'Куда отправить это сообщение?';
export const ROUTE_EXPIRED_TEXT = 'Время выбора вышло. Отправь сообщение из нужной темы.';
export const ROUTE_MISSING_TEXT = 'Сообщение уже не ждёт выбора. Отправь его из нужной темы.';
export const ROUTE_FORM_HINT = 'Сейчас задаётся название темы. Ответь там, где начался запрос, либо отмени и напиши снова.';

const parks = new Map();

function buttonLabel(name) {
  return clipUtf16(String(name || 'Тема'), 64);
}

export function attachTopicThread(message, threadId) {
  if (!message || !Number.isSafeInteger(threadId) || threadId <= 1) return false;
  message.message_thread_id = threadId;
  message.is_topic_message = true;
  return true;
}

/**
 * Place the parked General message into the chosen topic via Bot API forward.
 * Telegram does not let a bot relocate a user message as a native topic post;
 * forward keeps the original author in the topic timeline.
 */
export async function forwardParkedToTopic(api, message, threadId) {
  const chatId = message?.chat?.id;
  const messageId = message?.message_id;
  if (!api?.forwardMessage || !Number.isSafeInteger(chatId) || !Number.isSafeInteger(messageId) || messageId <= 0) {
    return { ok: false, reason: 'bad_message' };
  }
  if (!Number.isSafeInteger(threadId) || threadId <= 1) return { ok: false, reason: 'bad_topic' };
  try {
    const sent = await api.forwardMessage(chatId, chatId, messageId, { message_thread_id: threadId });
    return { ok: true, message: sent };
  } catch (error) {
    return { ok: false, reason: 'forward_failed', error };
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
  if (!Number.isSafeInteger(chatId)) return false;
  parks.set(chatId, { ctx, at: now });
  return true;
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

export function takeGeneralPark(chatId, now = Date.now()) {
  const park = parks.get(chatId);
  if (!park) return { ok: false, reason: 'missing' };
  if (now - park.at > ROUTE_PARK_TTL_MS) {
    parks.delete(chatId);
    return { ok: false, reason: 'expired' };
  }
  parks.delete(chatId);
  return { ok: true, park };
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
  actions.push({ text: 'Новая тема', callback_data: 'menu:newtask' });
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
  keyboard.push([{ text: 'Новая тема', callback_data: 'menu:newtask' }]);
  return {
    text: rest.length ? 'Другие темы. Выбери, куда отправить сообщение.' : 'Других тем нет. Создай новую или выбери из карточки выше.',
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
