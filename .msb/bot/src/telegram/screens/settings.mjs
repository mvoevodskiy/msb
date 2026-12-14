/**
 * Настройки, переменные окружения и сведения о сервере.
 * Дневной лимит и /cost → [spend](./spend.mjs).
 * Навигация: [Telegram](../README.md).
 */
import { InlineKeyboard } from 'grammy';
import { readOwnerServiceDefaults } from '../../../shared/service-env.mjs';
import { QUICK_KEYS, listEnvEntries, PROTECTED_KEYS } from '../../env/store.mjs';
import { envKeyReference } from '../../env/callback-key.mjs';
import { escapeHtml } from '../edit.mjs';
import { BLANK, describeSpendLimit } from './shared.mjs';
import { NOTICE_KINDS } from '../../notifications/mutes.mjs';

export function settingsScreen(state, { showEngines = true } = {}) {
  const limit = `💰 Лимит API: ${describeSpendLimit(state.dailySpendLimit)}`;
  const kb = new InlineKeyboard();
  kb.text('🔑 Переменные окружения', 'settings:env').row();
  kb.text('🔌 Подключения', 'settings:auth').row();
  if (showEngines) kb.text('⚙️ Движки', 'eng:home').row();
  kb.text('🎛 Маршрутизация задач', 'settings:routing').row();
  kb.text('🧾 Работа: коммиты', 'settings:work').row();
  kb.text('🤖 Мои боты', 'settings:bots').row();
  kb.text('🕐 Часовой пояс', 'settings:tz').row();
  kb.text('Напоминания и идеи', 'settings:digest').row();
  kb.text('🔕 Отключённые уведомления', 'nm:list').row();
  kb.text(limit, 'settings:limit').row();
  kb.text('🖥️ Состояние сервера', 'settings:server-status').row();
  kb.text('🔧 Системные', 'settings:extras').row();
  kb.text('« Назад', 'menu:back');
  const lines = ['<b>⚙️ Настройки</b>', '', 'Подключения, лимиты, сервер и системные опции.'];
  if (state.costPaused) lines.push('', '⚠️ <b>Лимит исчерпан — расходы на паузе</b>');
  lines.push(BLANK);
  return { text: lines.join('\n'), keyboard: kb };
}

export async function envScreen(env = process.env) {
  const entries = await listEnvEntries(env);
  const inherited = Object.keys(await readOwnerServiceDefaults(env)).sort();
  const lines = [
    '<b>🔑 Переменные окружения</b>',
    '',
    `Записей в <code>.env</code> бота: ${entries.length}`,
    'Это параметры, включая служебные; вход Codex хранится отдельно.',
    '',
  ];
  for (const e of entries.slice(0, 25)) {
    lines.push(`• <code>${escapeHtml(e.key)}</code> — ${escapeHtml(e.masked)}${e.protected ? ' 🔒' : ''}`);
    if (e.comment) lines.push(`   └ <i>${escapeHtml(e.comment.length > 300 ? e.comment.slice(0,300)+'…' : e.comment)}</i>`);
  }
  if (entries.length > 25) lines.push(`… и ещё ${entries.length - 25}`);
  if (inherited.length) lines.push('', 'Доступны из общих настроек служб:', ...inherited.map(key => `• <code>${escapeHtml(key)}</code>`));
  lines.push(BLANK);
  const kb = new InlineKeyboard();
  for (const q of QUICK_KEYS.slice(0, 6)) {
    kb.text(`➕ ${q.label}`, `settings:env:quick:${q.key}`).row();
  }
  kb.text('➕ Свой ключ', 'settings:env:add').row();
  for (const e of entries.filter((x) => !x.protected).slice(0, 8)) {
    kb.text(`🗑 ${e.key}`, `settings:env:delete:${envKeyReference(e.key)}`).row();
  }
  kb.text('« Назад', 'settings:back');
  return { text: lines.join('\n'), keyboard: kb };
}

/** Legacy two-step deletion. Opening this view never changes the env file. */
export function envDeleteScreen(key,comment) {
  const safeKey = escapeHtml(key);
  if (PROTECTED_KEYS.has(key)) return {
    text: `❌ ${safeKey} — защищённый ключ, удаление запрещено.`,
    keyboard: new InlineKeyboard().text('« Назад', 'settings:env'),
  };
  return {
    text: `Удалить <code>${safeKey}</code>?${comment ? `\n📝 <i>${escapeHtml(comment)}</i>\n` : ''}`,
    keyboard: new InlineKeyboard()
      .text('🗑 Да, удалить', `settings:env:confirm-delete:${envKeyReference(key)}`)
      .text('« Нет', 'settings:env'),
  };
}

export function tzScreen(state) {
  const tz = state.timezone || process.env.MSB_TIMEZONE || 'Europe/Moscow';
  return {
    text: `<b>🕐 Часовой пояс</b>\n\nСейчас: <code>${escapeHtml(tz)}</code>\n\nПришли новое имя зоны (например <code>Europe/Moscow</code> или <code>Asia/Yekaterinburg</code>).\n${BLANK}`,
    keyboard: new InlineKeyboard().text('« Назад', 'settings:back'),
  };
}

export function serverStatusScreen(cfg) {
  return {
    text: `<b>🖥️ Состояние сервера</b>

Бот: <code>${escapeHtml(cfg.botId)}</code>
Ядро: open-core <code>${escapeHtml(cfg.version)}</code>
Workspace: <code>${escapeHtml(cfg.workspace)}</code>
${BLANK}`,
    keyboard: new InlineKeyboard().text('« Назад', 'settings:back'),
  };
}

export function notificationsScreen({ kinds, complete }, note) {
  const lines = ['🔕 <b>Отключённые уведомления</b>', ''];
  const keyboard = new InlineKeyboard();
  if (note) lines.push(escapeHtml(note), '');
  if (kinds.length) {
    lines.push('Ты попросил это больше не присылать:');
    for (const kind of kinds) {
      const { name, short } = NOTICE_KINDS[kind];
      lines.push(`• ${name.charAt(0).toUpperCase()}${name.slice(1)}`);
      keyboard.text(`▶️ Вернуть: ${short}`, `nm:on:${kind}`).row();
    }
  } else if (complete) {
    lines.push('Ничего не отключено.');
    lines.push('Под повторяющимися уведомлениями есть кнопка «🔕 Больше не присылать». Что отключишь, появится здесь, и его можно будет вернуть.');
  }
  if (!complete) lines.push('Часть настроек не удалось прочитать.');
  lines.push('', '«🧪 Прислать примеры» пришлёт по одному примеру каждого уведомления: посмотреть, как выглядит, и проверить кнопки.', BLANK);
  keyboard.text('🧪 Прислать примеры', 'nm:demo').row().text('« Назад', 'settings:back');
  return { text: lines.join('\n'), keyboard };
}
