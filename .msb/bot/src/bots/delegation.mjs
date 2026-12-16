/**
 * Delegation between the owner's bots through a shared file queue under the msb root.
 * The delegating bot writes a self-contained task; the receiving bot asks the owner
 * (Approve / Reject buttons) unless the owner allowed passing new tasks at once;
 * the result returns to the delegating bot's topic and into its next turn there.
 * Loop guards: no hand-back to a bot already in the task chain, depth limit.
 * Wiring: [bot](../telegram/bot.mjs) markers/buttons, [main](../main.mjs) poller,
 * [turn](../agent/turn.mjs) results. Checks: tests/delegation.test.mjs.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { msbRoot, botId as currentBotId } from '../paths.mjs';
import { listTeamBots } from './team.mjs';
import { renderResponseHtml } from '../telegram/response.mjs';

export const MAX_DEPTH = 2;
export const APPROVAL_MODES = Object.freeze(['ask', 'auto']);
const MARKER = /\[ЗАДАЧА ДЛЯ:\s*([A-Za-z0-9_-]{1,32})\s*(?:[;,]\s*проект:\s*([^\]\n]{1,64}?))?\s*\]\s*([\s\S]*?)\s*\[\/ЗАДАЧА\]/g;

export function delegationDir(env = process.env) {
  return path.join(msbRoot(env), 'delegations');
}

const recordFile = (id, env) => path.join(delegationDir(env), id + '.json');

async function writeJson(file, data) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = file + '.' + randomUUID();
  await fs.writeFile(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  await fs.rename(tmp, file);
}

export async function readDelegation(id, env = process.env) {
  if (!/^[0-9a-f-]{36}$/.test(String(id))) return null;
  try { return JSON.parse(await fs.readFile(recordFile(id, env), 'utf8')); } catch { return null; }
}

export async function listDelegations(env = process.env, filter = () => true) {
  let names = [];
  try { names = (await fs.readdir(delegationDir(env))).filter(n => /^[0-9a-f-]{36}\.json$/.test(n)); } catch { return []; }
  const rows = [];
  for (const name of names) {
    const row = await readDelegation(name.slice(0, -5), env);
    if (row && filter(row)) rows.push(row);
  }
  return rows.sort((a, b) => a.createdAt - b.createdAt);
}

export async function updateDelegation(id, change, env = process.env) {
  const row = await readDelegation(id, env);
  if (!row) return null;
  const next = change({ ...row });
  if (!next) return null;
  next.updatedAt = Date.now();
  await writeJson(recordFile(id, env), next);
  return next;
}

// ---- approval settings: owner default, optional per receiving bot ----
const settingsFile = env => path.join(delegationDir(env), 'settings.json');

export async function readApprovalSettings(env = process.env) {
  try {
    const data = JSON.parse(await fs.readFile(settingsFile(env), 'utf8'));
    return { mode: APPROVAL_MODES.includes(data.mode) ? data.mode : 'ask', bots: data.bots && typeof data.bots === 'object' ? data.bots : {} };
  } catch { return { mode: 'ask', bots: {} }; }
}

export async function setApprovalMode(mode, { bot } = {}, env = process.env) {
  const settings = await readApprovalSettings(env);
  if (bot) {
    if (APPROVAL_MODES.includes(mode)) settings.bots[bot] = mode; else delete settings.bots[bot];
  } else settings.mode = APPROVAL_MODES.includes(mode) ? mode : 'ask';
  await writeJson(settingsFile(env), settings);
  return settings;
}

export function approvalFor(settings, bot) {
  return APPROVAL_MODES.includes(settings?.bots?.[bot]) ? settings.bots[bot] : settings?.mode === 'auto' ? 'auto' : 'ask';
}

/** Split a reply into text for the owner and delegated tasks. */
export function parseDelegationMarkers(text) {
  const tasks = [];
  const clean = String(text || '').replace(MARKER, (_, to, project, body) => {
    if (body.trim()) tasks.push({ to, task: body.trim(), ...(project?.trim() ? { project: project.trim() } : {}) });
    return '';
  }).replace(/\n{3,}/g, '\n\n').trim();
  return { text: clean, tasks };
}

/**
 * Create one delegation with loop guards. parent: the delegation the current turn
 * executes (null for an owner turn). Returns { ok, record } or { ok: false, reason }.
 */
export async function createDelegation({ from = null, to, task, project = null, origin = null, parent = null, team } = {}, env = process.env) {
  const sender = from || currentBotId(env);
  const bots = team || await listTeamBots(env);
  if (!bots.some(bot => bot.id === to)) return { ok: false, reason: 'unknown-bot' };
  if (to === sender) return { ok: false, reason: 'self' };
  const chain = [...(parent?.chain || []), sender];
  if (chain.includes(to)) return { ok: false, reason: 'loop' };
  const depth = (parent?.depth || 0) + 1;
  if (depth > MAX_DEPTH) return { ok: false, reason: 'depth' };
  const now = Date.now();
  const record = { id: randomUUID(), from: sender, to, task: String(task).slice(0, 20000), chain, depth,
    rootId: parent?.rootId || null, parentId: parent?.id || null, origin, status: 'pending', createdAt: now, updatedAt: now,
    ...(project ? { project: String(project).slice(0, 64) } : {}) };
  if (!record.rootId) record.rootId = record.id;
  await writeJson(recordFile(record.id, env), record);
  return { ok: true, record };
}

const REASONS = { 'unknown-bot': 'такого бота нет', self: 'это я сам', loop: 'задача уже прошла через этого бота', depth: 'слишком длинная цепочка передач' };

/** Markers in a reply → delegations; the reply gets one status line per task. */
export async function processDelegationMarkers(text, { origin, parent = null, env = process.env } = {}) {
  const { text: clean, tasks } = parseDelegationMarkers(text);
  if (!tasks.length) return { text: String(text || ''), created: [] };
  const created = [];
  const lines = [];
  for (const item of tasks) {
    const out = await createDelegation({ to: item.to, task: item.task, project: item.project, origin, parent }, env).catch(() => ({ ok: false, reason: 'error' }));
    if (out.ok) { created.push(out.record); lines.push('📨 Задача передана боту ' + item.to + '. Результат придёт сюда.'); }
    else lines.push('⚠️ Не передал задачу боту ' + item.to + ': ' + (REASONS[out.reason] || 'ошибка записи') + '.');
  }
  return { text: [clean, ...lines].filter(Boolean).join('\n\n'), created };
}

/** Topic name for a delegated task: its first meaningful line. */
export function delegationTopicName(record) {
  const line = String(record.task || '').split('\n').map(s => s.replace(/^[#>*\-\s]+/, '').trim()).find(Boolean) || 'Задача';
  const name = 'От ' + record.from + ': ' + line;
  return name.length > 80 ? name.slice(0, 79) + '…' : name;
}

export function delegationPrompt(record) {
  return ['Задача от бота ' + record.from + ' (передана по поручению владельца).', '', record.task, '',
    'Выполни её в своей зоне ответственности и закончи коротким отчётом: что сделано, как проверено, что осталось. Отчёт вернётся отправителю.'].join('\n');
}

export function approvalMessage(record) {
  return {
    text: '📨 <b>Задача от бота ' + escape(record.from) + '</b>\n\n' + escape(record.task.slice(0, 3000)) + '\n\nЗапустить?',
    keyboard: { inline_keyboard: [[{ text: '✅ Одобрить', callback_data: 'dlg:ok:' + record.id }, { text: '✖️ Отклонить', callback_data: 'dlg:no:' + record.id }]] },
  };
}

function escape(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const REPORT_TAGS = /<\/?(?:h[1-6]|p|br|div|ul|ol|li|b|strong|i|em|u|s|code|pre|a|blockquote|span|hr|table|tr|td|th|tbody|thead)\b[^<>]*>/i;
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
const unescapeHtml = text => text.replace(/&(amp|lt|gt|quot|apos|nbsp|#39);/g, (_m, name) => ENTITIES[name]);

/**
 * A delegated report may come as HTML (model wrote <h3>, <p>, <b>…). Telegram rejects
 * block tags and escape() showed them raw. HTML → Markdown-like text that keeps every
 * word; plain/Markdown reports pass unchanged. The result is stored for the sender's
 * next turn and rendered for Telegram via renderResponseHtml.
 */
export function reportToMarkdown(value) {
  let text = String(value ?? '');
  if (!REPORT_TAGS.test(text)) return text;
  const codes = [];
  const hold = v => '\u0001' + (codes.push(v) - 1) + '\u0001';
  text = text
    .replace(/<pre\b[^>]*>(?:\s*<code\b[^>]*>)?([\s\S]*?)(?:<\/code>\s*)?<\/pre>/gi, (_m, c) => hold('\n```\n' + unescapeHtml(c.replace(/<[^>]+>/g, '')).trim() + '\n```\n'))
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, c) => hold('`' + unescapeHtml(c.replace(/<[^>]+>/g, '')) + '`'))
    .replace(/<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/gi, (_m, c) => '\n\n**' + c.trim() + '**\n')
    .replace(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, label) => '[' + label.trim() + '](' + unescapeHtml(href) + ')')
    .replace(/<\/?(?:b|strong)\b[^>]*>/gi, '**')
    .replace(/<\/?(?:i|em)\b[^>]*>/gi, '_')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n• ')
    .replace(/<hr\b[^>]*>/gi, '\n———\n')
    .replace(/<\/(?:p|div|ul|ol|blockquote|table|tr|h[1-6])>/gi, '\n\n')
    .replace(/<\/?(?:h[1-6]|p|div|ul|ol|li|u|s|span|blockquote|table|tr|td|th|tbody|thead)\b[^<>]*>/gi, '');
  text = unescapeHtml(text).replace(/\u0001(\d+)\u0001/g, (_m, i) => codes[Number(i)]);
  return text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Report for Telegram (parse_mode HTML): Markdown/HTML → supported Telegram HTML. */
export function reportToTelegramHtml(value) {
  return renderResponseHtml(reportToMarkdown(value));
}

/** Owner's decision from the buttons; only the receiving bot decides its own tasks. */
export async function decideDelegation(id, approve, env = process.env) {
  const me = currentBotId(env);
  return updateDelegation(id, row => (row.to === me && row.status === 'pending'
    ? { ...row, status: approve ? 'approved' : 'rejected', decidedAt: Date.now() } : null), env);
}

/**
 * One poll step of this bot. Receiver: notify pending (or auto-approve), run approved.
 * Sender: post finished results into the origin topic.
 */
export async function pollDelegations({ send, runTurn, env = process.env, now = Date.now() } = {}) {
  const me = currentBotId(env);
  const settings = await readApprovalSettings(env);
  for (const row of await listDelegations(env, r => r.to === me && r.status === 'pending' && !r.notifiedAt)) {
    if (approvalFor(settings, me) === 'auto') {
      await updateDelegation(row.id, r => (r.status === 'pending' ? { ...r, status: 'approved', decidedAt: now, auto: true } : null), env);
    } else {
      const message = approvalMessage(row);
      await send?.({ text: message.text, keyboard: message.keyboard });
      await updateDelegation(row.id, r => ({ ...r, notifiedAt: now }), env);
    }
  }
  for (const row of await listDelegations(env, r => r.to === me && r.status === 'approved')) {
    const claimed = await updateDelegation(row.id, r => (r.status === 'approved' ? { ...r, status: 'running', startedAt: now } : null), env);
    if (!claimed) continue;
    let out;
    try { out = await runTurn(delegationPrompt(claimed), claimed); } catch (error) { out = { ok: false, text: String(error?.message || error) }; }
    const nested = await processDelegationMarkers(reportToMarkdown(out?.text || ''), { origin: claimed.origin, parent: claimed, env });
    await updateDelegation(row.id, r => ({ ...r, status: out?.ok ? 'done' : 'failed', result: nested.text.slice(0, 12000), finishedAt: Date.now(),
      ...(out?.topic ? { receiverTopic: out.topic } : {}) }), env);
    await send?.({ text: (out?.ok ? '✅ Выполнил задачу от бота ' : '⚠️ Не выполнил задачу от бота ') + claimed.from + '.' +
      (out?.note ? '\n' + out.note : '') + '\n\n' + reportToTelegramHtml(nested.text.slice(0, 3500)), ...(out?.topic ? { origin: out.topic } : {}) });
  }
  for (const row of await listDelegations(env, r => r.from === me && ['done', 'failed', 'rejected'].includes(r.status) && !r.deliveredAt)) {
    const head = row.status === 'done' ? '✅ Бот ' + row.to + ' выполнил задачу.' : row.status === 'rejected'
      ? '✖️ Владелец отклонил задачу для бота ' + row.to + '.' : '⚠️ Бот ' + row.to + ' не выполнил задачу.';
    await send?.({ text: head + (row.result ? '\n\n' + reportToTelegramHtml(reportToMarkdown(row.result).slice(0, 3500)) : ''), origin: row.origin });
    await updateDelegation(row.id, r => ({ ...r, deliveredAt: Date.now() }), env);
  }
}

/** Results delivered to a topic that its next turn has not read yet; marks them read. */
export async function takeTopicResults({ threadId = null, env = process.env } = {}) {
  const me = currentBotId(env);
  const rows = await listDelegations(env, r => r.from === me && r.deliveredAt && !r.consumedAt &&
    (r.origin?.threadId ?? null) === (threadId ?? null));
  for (const row of rows) await updateDelegation(row.id, r => ({ ...r, consumedAt: Date.now() }), env);
  if (!rows.length) return '';
  return ['## Результаты переданных задач', ...rows.map(r => '### ' + r.to + ' — ' + r.status + '\nЗадача: ' + r.task.slice(0, 600) + '\n\n' + (reportToMarkdown(r.result) || '(без отчёта)'))].join('\n\n');
}
