/**
 * Captured cwd → optional current task/day memory/knowledge, supplementing owner
 * context from the base [system prompt](../agent/system-prompt.mjs), never replacing it.
 * Daily notes are read from the base workspace for every turn, whatever the cwd, and
 * additionally from the selected project; a project decisions log is read from its tail.
 * Old nHA/uHA/c1: [contract](../../tests/reference/parity-projects-contract.txt).
 * [Execution checks](../../tests/project-execution.test.mjs), [context boundaries](../../tests/project-context.test.mjs).
 * Reads only, no native histories.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

export const DECISIONS_FILE = 'knowledge/decisions.md';
const NOTE_LIMIT = 50000;
const DECISIONS_TAIL = 8000;

export function workingDay(now = Date.now(), timezone = 'UTC') {
  try { return new Intl.DateTimeFormat('sv-SE', {timeZone:timezone, year:'numeric', month:'2-digit', day:'2-digit'}).format(new Date(now)); }
  catch { return new Date(now).toISOString().slice(0,10); }
}
function cleanRoles(text) {
  return text.replace(/<\/?(?:system|assistant|user|human)(?:\s[^>]*)?>/gi, '')
    .replace(/^(?:system|assistant|human)\s*:/gim, '');
}
function contextText(text) {
  const value = cleanRoles(text);
  return value.length > NOTE_LIMIT ? value.slice(0,NOTE_LIMIT) + '\n[...truncated]' : value;
}
/** Newest entries are appended at the end of a log, so keep its tail. */
function tailText(text, limit) {
  const value = cleanRoles(text);
  if (value.length <= limit) return value;
  const cut = value.slice(value.length - limit);
  const line = cut.indexOf('\n');
  return '[...начало журнала опущено]\n' + (line >= 0 ? cut.slice(line + 1) : cut);
}
async function readWithin(root, relative) {
  const [base, file] = await Promise.all([fs.realpath(root), fs.realpath(path.join(root, relative))]);
  const within = path.relative(base, file);
  if (within === '..' || within.startsWith('..' + path.sep) || path.isAbsolute(within)) return null;
  return fs.readFile(file, 'utf8');
}
async function localText(root, relative, shape = contextText) {
  try {
    const text = await readWithin(root, relative);
    return text == null ? '' : shape(text).trim();
  } catch { return ''; } // Old B0: optional context failures must not block a turn.
}
async function sameDir(a, b) {
  try { return (await fs.realpath(a)) === (await fs.realpath(b)); } catch { return path.resolve(a) === path.resolve(b); }
}

export async function workingContext(options) {
  return (await workingContextBlocks(options)).map(block => '## ' + block.title + '\n' + block.text).join('\n\n');
}

/** Same context as separate titled blocks, so a resumed session can receive only changed ones. */
export async function workingContextBlocks({cwd, workspace, timezone = 'UTC', now = Date.now()}) {
  const day = workingDay(now, timezone);
  const shared = workspace && !await sameDir(workspace, cwd) ? workspace : null;
  const sources = [
    ['Активная задача', cwd, '.current-task.md'],
    ...(shared ? [['Заметки за сегодня (общие)', shared, 'memory/' + day + '.md']] : []),
    ['Заметки за сегодня', cwd, 'memory/' + day + '.md'],
    ['База знаний', cwd, 'knowledge/_index.md'],
  ];
  const contents = await Promise.all(sources.map(([, root, file]) => localText(root, file)));
  const decisions = await localText(cwd, DECISIONS_FILE, text => tailText(text, DECISIONS_TAIL));
  const blocks = contents.flatMap((text,i) => text ? [{ title: sources[i][0], text, file: path.join(sources[i][1], sources[i][2]) }] : []);
  if (decisions) blocks.push({ title: 'Журнал решений (' + DECISIONS_FILE + ')', text: decisions, file: path.join(cwd, DECISIONS_FILE) });
  return blocks;
}
