/**
 * Доска напоминаний и идей основного бота.
 * Сроки считает [policy](./policy.mjs). Письмо шлёт [tick](./tick.mjs).
 * Чужой бот эту доску не шлёт: ему принадлежит только входящий перенос.
 * Проверки: [digest-board](../../tests/digest-board.test.mjs).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { withFileLock } from '../../shared/file-lock.mjs';
import { botRoot } from '../paths.mjs';
import { emptyBoard } from './policy.mjs';

export function boardEnv(env = process.env) {
  return { ...env, MSB_BOT_ID: 'default' };
}

export function boardPath(env = process.env) {
  return path.join(botRoot(boardEnv(env)), 'digest', 'board.json');
}

function normalize(raw) {
  const board = emptyBoard();
  if (!raw || typeof raw !== 'object') return board;
  const settings = { ...board.settings, ...(raw.settings || {}) };
  settings.reminderDays = cleanDays(settings.reminderDays, board.settings.reminderDays);
  settings.ideaDays = cleanDays(settings.ideaDays, board.settings.ideaDays);
  settings.reminderHour = hour(settings.reminderHour, 9);
  settings.ideaHour = hour(settings.ideaHour, 15);
  return {
    ...board,
    ...raw,
    settings,
    slots: raw.slots && typeof raw.slots === 'object' ? raw.slots : {},
    items: Array.isArray(raw.items) ? raw.items : [],
    tombstones: Array.isArray(raw.tombstones) ? raw.tombstones : [],
    deliveries: Array.isArray(raw.deliveries) ? raw.deliveries : [],
  };
}

function cleanDays(value, fallback) {
  if (!Array.isArray(value)) return fallback;
  return [...new Set(value.map(Number).filter(day => day >= 0 && day <= 6))];
}

function hour(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 && number <= 23 ? number : fallback;
}

async function readFileBoard(file) {
  try {
    return normalize(JSON.parse(await fs.readFile(file, 'utf8')));
  } catch (error) {
    if (error?.code === 'ENOENT') return emptyBoard();
    throw error;
  }
}

export async function readBoard(env = process.env) {
  return readFileBoard(boardPath(env));
}

export async function updateBoard(change, env = process.env) {
  const file = boardPath(env);
  return withFileLock(path.resolve(file), async () => {
    const board = await readFileBoard(file);
    const next = normalize(await change(board));
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp.${process.pid}`;
    await fs.writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(tmp, file);
    return next;
  });
}

export async function toggleDay(kind, day, env = process.env) {
  const number = Number(day);
  if (!Number.isInteger(number) || number < 0 || number > 6) return readBoard(env);
  const key = kind === 'idea' ? 'ideaDays' : 'reminderDays';
  return updateBoard(board => {
    const days = new Set(board.settings[key]);
    if (days.has(number)) days.delete(number);
    else days.add(number);
    board.settings[key] = WEEK_ORDER.filter(item => days.has(item));
    return board;
  }, env);
}

const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];
