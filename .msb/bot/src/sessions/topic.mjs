/**
 * Private-topic registry: one Telegram topic is one CLI session.
 * General (thread 1) is the control topic and is not a dialogue.
 * [Turn save](../agent/session-result.mjs) writes the native id back here.
 * [Telegram menu](../telegram/topic-menu.mjs) creates topics and moves settings.
 * [Checks](../../tests/topic-sessions.test.mjs).
 */
import { clipUtf16 } from '../history/clip.mjs';

export const COMPACT_OFFER_PERCENT = 70;
export const CONTROL_TOPIC_NAME = 'Управление';
export const MANAGEMENT_COMMANDS = new Set([
  'start', 'newtask', 'sessions', 'projects', 'settings', 'pult', 'status', 'cost',
  'monitor', 'digest', 'sources', 'skills', 'feedback', 'connect', 'recovery', 'help',
  'autostatus', 'autoactions', 'claude', 'openclaw',
]);

export function topicsActive(state) {
  return state?.privateTopicPilot === true && state.engine !== 'oc';
}

export function messageThread(ctx) {
  const thread = (ctx?.message || ctx?.callbackQuery?.message)?.message_thread_id;
  return Number.isSafeInteger(thread) && thread > 0 ? thread : 1;
}

export function isOwnerPrivate(ctx) {
  return ctx?.chat?.type === 'private' && Number.isSafeInteger(ctx.chat.id) && ctx.chat.id > 0
    && ctx.chat.id === ctx.from?.id;
}

export function commandOf(text) {
  const match = /^\/([a-z0-9_]+)(?:@[\w_]+)?(?:\s|$)/i.exec(String(text || ''));
  return match ? match[1].toLowerCase() : '';
}

export function isManagementCommand(text) {
  return MANAGEMENT_COMMANDS.has(commandOf(text));
}

/** Replies that follow use General, because grammY copies the source thread. */
export function detachToGeneral(ctx) {
  const message = ctx?.message || ctx?.callbackQuery?.message;
  if (!message) return;
  message.is_topic_message = false;
  delete message.message_thread_id;
}

export function topicRow(state, threadId) {
  const row = state?.privateTopics?.topics?.[threadId];
  return row && typeof row === 'object' && !Array.isArray(row) ? row : null;
}

export function topicForSession(state, sessionId) {
  const topics = state?.privateTopics?.topics;
  if (!sessionId || !topics) return null;
  for (const [id, row] of Object.entries(topics)) {
    if (row?.sessionId === sessionId) return { threadId: Number(id), row };
  }
  return null;
}

export function sessionTopicName(row, taken = []) {
  const raw = String(row?.firstPrompt || '').replace(/\s+/g, ' ').replace(/[\p{Cc}\p{Cf}]/gu, '').trim();
  const seed = clipUtf16(raw || 'Сессия', 80);
  const used = new Set(taken.map(name => String(name).toLowerCase()));
  let name = seed;
  let number = 2;
  while (used.has(name.toLowerCase())) {
    const suffix = ` ${number++}`;
    name = clipUtf16(seed, Math.max(1, 128 - Array.from(suffix).length)) + suffix;
  }
  return name;
}

export function compactDecision(offered, percent) {
  if (!Number.isInteger(percent)) return 'keep';
  if (percent < COMPACT_OFFER_PERCENT) return offered ? 'clear' : 'keep';
  return offered ? 'keep' : 'offer';
}

export function bindTopicResult(state, topic, result) {
  const row = topicRow(state, topic?.threadId);
  if (!row || (row.generation || 0) !== (topic.generation || 0) || !result?.sessionId) return false;
  row.sessionId = result.sessionId;
  if (result.providerId) row.providerId = result.providerId;
  else if (topic.providerId) row.providerId = topic.providerId;
  if (topic.project) row.project = topic.project;
  delete row.transcriptPending;
  return true;
}

export function clearTopicSession(state, threadId) {
  const row = topicRow(state, threadId);
  if (!row) return false;
  const previous = row.sessionId;
  delete row.sessionId;
  delete row.compactOffered;
  delete row.transcriptPending;
  row.generation = (row.generation || 0) + 1;
  if (previous && state.ccSessionId === previous) {
    delete state.ccSessionId;
    delete state.lastCcUsage;
    state.sessionEpoch = (Number.isSafeInteger(state.sessionEpoch) ? state.sessionEpoch : 0) + 1;
  }
  return true;
}
