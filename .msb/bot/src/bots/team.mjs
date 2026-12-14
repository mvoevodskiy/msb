/**
 * The owner's bots as a team: each bot's role file and a compact roster of the
 * others, built from the bots directory (never hardcoded), so a bot can decide
 * on its own which bot a task belongs to. Wording is agent- and model-neutral.
 * Used by [system prompt](../agent/system-prompt.mjs); delegation → [delegation](./delegation.mjs).
 * Checks: tests/bot-team.test.mjs.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { msbRoot, botId as currentBotId } from '../paths.mjs';

export const ROLE_FILE = 'ROLE.md';
export const ROLE_TEMPLATE = [
  '# Роль бота',
  '',
  'Имя: (как владелец называет этого бота)',
  'Зона ответственности: (одной строкой — какие задачи этот бот берёт на себя)',
  '',
  '## Что делает',
  '- (основные виды задач)',
  '',
  '## Что передаёт другим ботам',
  '- (задачи, которые лучше выполнит другой бот команды)',
  '',
].join('\n');

const BOT_ID = /^[a-zA-Z0-9_-]{1,32}$/;

export function botsDir(env = process.env) {
  return path.join(msbRoot(env), 'bots');
}

export function roleFile(id, env = process.env) {
  return path.join(botsDir(env), id, ROLE_FILE);
}

export async function readRole(id, env = process.env) {
  try { return (await fs.readFile(roleFile(id, env), 'utf8')).trim(); } catch { return ''; }
}

/** Create this bot's role file from the generic template once; never overwrite. */
export async function ensureRoleFile(env = process.env) {
  const file = roleFile(currentBotId(env), env);
  try {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, ROLE_TEMPLATE, { flag: 'wx', mode: 0o644 });
    return true;
  } catch { return false; }
}

const placeholder = value => !value || /^\(.*\)$/.test(value.trim());

/** Name and area of responsibility from a role file; unfilled template lines count as empty. */
export function roleSummary(text, id) {
  const field = name => {
    const m = new RegExp('^' + name + ':\\s*(.+)$', 'mi').exec(String(text || ''));
    return m && !placeholder(m[1]) ? m[1].trim().slice(0, 240) : '';
  };
  return { id, name: field('Имя') || id, area: field('Зона ответственности') };
}

export async function listTeamBots(env = process.env) {
  let names = [];
  try {
    const entries = await fs.readdir(botsDir(env), { withFileTypes: true });
    names = entries.filter(e => e.isDirectory() && BOT_ID.test(e.name)).map(e => e.name);
  } catch { /* single bot */ }
  const out = [];
  for (const id of names.sort()) {
    const dir = path.join(botsDir(env), id);
    const configured = await fs.access(path.join(dir, '.env')).then(() => true, () => false);
    if (!configured && id !== currentBotId(env)) continue;
    out.push(roleSummary(await readRole(id, env), id));
  }
  return out;
}

export async function rolePrompt(env = process.env) {
  const text = await readRole(currentBotId(env), env);
  return text && text !== ROLE_TEMPLATE.trim() ? '# Твоя роль (' + roleFile(currentBotId(env), env) + ')\n\n' + text : '';
}

/** Compact roster of the other bots and how to hand a task over. Empty for a single bot. */
export async function rosterPrompt(env = process.env, { bots } = {}) {
  const me = currentBotId(env);
  const others = (bots || await listTeamBots(env)).filter(bot => bot.id !== me);
  if (!others.length) return '';
  return [
    '## Другие боты владельца',
    ...others.map(bot => '- ' + bot.id + (bot.name !== bot.id ? ' («' + bot.name + '»)' : '') + ' — ' + (bot.area || 'зона ответственности не описана')),
    'Если задача или её часть относится к зоне другого бота, передай её сам, не спрашивая, кому. Составь самодостаточное задание: цель; контекст; исходные данные и материалы (пути, ссылки); критерий готовности; что вернуть. Формат в ответе:',
    '[ЗАДАЧА ДЛЯ: id-бота; проект: имя-проекта]   (проект — если задача относится к проекту получателя; иначе без него)',
    'текст задания',
    '[/ЗАДАЧА]',
    'Задание уходит после подтверждения владельца (если он не разрешил передавать сразу); результат придёт в эту же беседу. Не передавай задачу обратно тому, кто её прислал.',
  ].join('\n');
}
