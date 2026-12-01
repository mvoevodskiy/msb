/**
 * Private topic links and menu. [Router](../topic-menu.mjs) owns input and delivery.
 * [Registry](../../sessions/topic.mjs) supplies rows and pagination.
 * [Checks](../../../tests/topic-sessions.test.mjs).
 */
import { openTopicsPage } from '../../sessions/topic.mjs';

export function topicLink(profile, threadId) {
  const name = profile?.topics?.[threadId]?.name;
  if (!name || !/^[A-Za-z0-9_]+$/.test(profile?.username || '')) return null;
  return { text: name, url: `https://t.me/${profile.username}/${threadId}` };
}

export function openTopicsScreen(profile, page) {
  const view = openTopicsPage(profile, page);
  if (!view.total) return null;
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
  return {
    text: 'Открытые темы. Пустая тема тоже здесь, пока в неё не написали.',
    keyboard: { inline_keyboard: keyboard },
  };
}
