/**
 * Дни писем в настройках основного бота.
 * Напоминания и идеи не делят один час по умолчанию.
 * Маршрут: [settings](../telegram/routes/settings.mjs).
 */
import { InlineKeyboard } from 'grammy';
import { WEEKDAY_LABEL, WEEKDAYS } from './policy.mjs';
import { readBoard } from './store.mjs';

export async function digestSettingsScreen(env = process.env) {
  const board = await readBoard(env);
  const settings = board.settings;
  const kb = new InlineKeyboard();
  kb.text('Напоминания', 'settings:digest').row();
  for (const day of WEEKDAYS) kb.text(mark(settings.reminderDays, day), `settings:digest:r:${day}`);
  kb.row();
  kb.text('Идеи', 'settings:digest').row();
  for (const day of WEEKDAYS) kb.text(mark(settings.ideaDays, day), `settings:digest:i:${day}`);
  kb.row().text('« Назад', 'settings:back');
  const text = [
    '<b>Напоминания и идеи</b>',
    '',
    'Письма шлёт основной бот в отдельную тему. Дни общие для всех его ботов.',
    `Напоминания в ${settings.reminderHour}:00. Идеи в ${settings.ideaHour}:00.`,
    'Пустой список не приходит. Пока срок пункта не вышел, его нет в письме.',
    '',
    `Напоминания: ${list(settings.reminderDays)}`,
    `Идеи: ${list(settings.ideaDays)}`,
  ].join('\n');
  return { text, keyboard: kb };
}

function mark(days, day) {
  return `${days.includes(day) ? '●' : '○'} ${WEEKDAY_LABEL[day]}`;
}

function list(days) {
  return days.length ? days.map(day => WEEKDAY_LABEL[day]).join(', ') : 'выключены';
}
