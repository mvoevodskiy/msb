/**
 * Private topic links and menu. [Router](../topic-menu.mjs) owns input and delivery.
 * [Registry](../../sessions/topic.mjs) supplies rows and pagination.
 * [Checks](../../../tests/topic-sessions.test.mjs).
 */
import { selectedSessionProvider } from '../../../shared/session-starts.mjs';
import { getProvider } from '../../providers/providers.mjs';
import { openTopicsPage } from '../../sessions/topic.mjs';

export function topicLink(profile, threadId) {
  const name = profile?.topics?.[threadId]?.name;
  if (!name || !/^[A-Za-z0-9_]+$/.test(profile?.username || '')) return null;
  return { text: name, url: `https://t.me/${profile.username}/${threadId}` };
}

export function openTopicsScreen(state, { page = 0, focusThreadId, showTransfers = true } = {}) {
  const profile = state.privateTopics;
  const view = openTopicsPage(profile, page, focusThreadId);
  if (!view.total && !profile?.firstTopicSetup) return null;
  const keyboard = [];
  const selected = selectedSessionProvider(state);
  for (const row of view.rows) {
    const link = topicLink(profile, row.threadId);
    const provider = getProvider(profile.topics[row.threadId]?.providerId || selected);
    const suffix = provider ? ' · ' + provider.title : '';
    const title = suffix && !row.name.endsWith(suffix) ? row.name + suffix : row.name;
    const open = link ? { text: title, url: link.url } : { text: title, callback_data: 'topicopen:' + row.threadId };
    keyboard.push(showTransfers ? [open, { text: 'Перенести', callback_data: 'topicmove:' + row.threadId }] : [open]);
  }
  if (view.pages > 1) {
    const nav = [];
    if (view.page > 0) nav.push({ text: '«', callback_data: 'topicpage:' + (view.page - 1) });
    if (view.page < view.pages - 1) nav.push({ text: '»', callback_data: 'topicpage:' + (view.page + 1) });
    if (nav.length) keyboard.push(nav);
  }
  keyboard.push([{ text: '🆕 Новая тема', callback_data: 'menu:newtask' }]);
  keyboard.push([{ text: 'Архив сессий', callback_data: 'topics:archive' }]);
  if (profile.firstTopicSetup) keyboard.push([{ text: 'Продолжить создание', callback_data: 'topics:continue' }]);
  return {
    text: view.total ? 'Открытые темы. Пустая тема тоже здесь, пока в неё не написали.' : 'Есть незавершённое создание темы.',
    keyboard: { inline_keyboard: keyboard },
  };
}
