/**
 * Per-native-session ledger of the context sections already delivered.
 * Agents whose native session keeps the prompt in its history (see
 * sessionKeepsContext in [providers](../providers/providers.mjs)) get the full
 * context only on the first turn; a resumed turn gets a compact delta: current
 * time, the sections whose content hash changed, the removed ones, and the paths
 * to re-read if the session lost its opening context (for example after a
 * compaction). Agents that take the system prompt anew on each call keep getting
 * the full prompt. Checks: tests/context-ledger.test.mjs.
 */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export const LEDGER_FILE = 'context-ledger.json';
const MAX_SESSIONS = 300;
const SECTION_BUDGET = 16000;

export function sectionHashes(sections) {
  const hashes = {};
  for (const { key, text } of sections) hashes[key] = createHash('sha256').update(String(text)).digest('hex').slice(0, 16);
  return hashes;
}

function ledgerPath(dir) { return path.join(dir, LEDGER_FILE); }

export async function readLedger(dir) {
  try {
    const data = JSON.parse(await fs.readFile(ledgerPath(dir), 'utf8'));
    return data && typeof data === 'object' && data.sessions && typeof data.sessions === 'object' ? data : { sessions: {} };
  } catch { return { sessions: {} }; }
}

export async function ledgerEntry(dir, sessionId) {
  if (!sessionId) return null;
  const entry = (await readLedger(dir)).sessions[sessionId];
  return entry && entry.hashes && typeof entry.hashes === 'object' ? entry : null;
}

/** Remember what a native session has received; oldest entries are pruned. */
export async function recordLedger(dir, sessionId, hashes, now = Date.now()) {
  if (!sessionId || !hashes) return;
  await fs.mkdir(dir, { recursive: true });
  const ledger = await readLedger(dir);
  ledger.sessions[sessionId] = { at: now, hashes };
  const ids = Object.keys(ledger.sessions).sort((a, b) => (ledger.sessions[b].at || 0) - (ledger.sessions[a].at || 0));
  for (const id of ids.slice(MAX_SESSIONS)) delete ledger.sessions[id];
  const file = ledgerPath(dir), tmp = file + '.' + randomUUID();
  await fs.writeFile(tmp, JSON.stringify(ledger) + '\n', { mode: 0o600 });
  await fs.rename(tmp, file);
}

export async function forgetLedger(dir, sessionId) {
  const ledger = await readLedger(dir);
  if (!ledger.sessions[sessionId]) return;
  delete ledger.sessions[sessionId];
  const file = ledgerPath(dir), tmp = file + '.' + randomUUID();
  await fs.writeFile(tmp, JSON.stringify(ledger) + '\n', { mode: 0o600 });
  await fs.rename(tmp, file);
}

function localTime(now, timezone) {
  try {
    return new Intl.DateTimeFormat('ru-RU', { timeZone: timezone, dateStyle: 'full', timeStyle: 'short' }).format(new Date(now)) + ' (' + timezone + ')';
  } catch { return new Date(now).toISOString(); }
}

function clip(text) {
  return text.length > SECTION_BUDGET ? text.slice(0, SECTION_BUDGET) + '\n[...обрезано, полный текст — в файле]' : text;
}

/**
 * Compact update for a resumed session. Returns { text, changed } where changed
 * lists the keys sent again.
 */
export function buildContextDelta({ sections, files = [], previous, now = Date.now(), timezone = 'UTC' }) {
  const current = sectionHashes(sections);
  const before = previous || {};
  const changed = sections.filter(({ key }) => before[key] !== current[key]);
  const removed = Object.keys(before).filter(key => !(key in current));
  const lines = [
    '# Обновление контекста',
    'Полный контекст (правила владельца, память, порядок работы) передан в начале этой сессии и действует.',
    'Сейчас: ' + localTime(now, timezone) + '.',
  ];
  if (files.length) {
    lines.push('Если начало сессии тебе недоступно (например, после сжатия истории), перечитай: ' + files.map(f => JSON.stringify(f)).join(', ') + '.');
  }
  if (!changed.length && !removed.length) lines.push('С прошлого хода контекст не менялся.');
  if (removed.length) lines.push('Больше не действуют разделы: ' + removed.join(', ') + '.');
  const parts = [lines.join('\n')];
  if (changed.length) {
    parts.push('Изменилось с прошлого хода (новый текст заменяет прежний):');
    for (const section of changed) parts.push(clip(section.text));
  }
  return { text: parts.join('\n\n'), changed: changed.map(section => section.key), hashes: current };
}
