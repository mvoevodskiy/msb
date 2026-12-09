/**
 * Private-topic registry: the registered Telegram chat and thread select a CLI session.
 * After the first topic is bound, General (thread 1) is the control view.
 * Project choice is not a General command: it stays in the dialogue topic
 * and writes that row's project ([selection](../projects/selection.mjs)).
 * lastActiveAt ranks lobby route picks; [Telegram menu](../telegram/topic-menu.mjs)
 * and [lobby park](../telegram/topic-route.mjs) consume those picks.
 * [Turn save](../agent/session-result.mjs) writes the native id back here.
 * [State](../state.mjs) reads older bindings into this registry's row format.
 * [Checks](../../tests/topic-sessions.test.mjs).
 */
import { clipUtf16 } from '../history/clip.mjs';
import { isProviderSession, selectedSessionProvider } from '../../shared/session-starts.mjs';

export const COMPACT_OFFER_PERCENT = 70;
export const MANAGEMENT_COMMANDS = new Set([
  'start', 'newtask', 'sessions', 'settings', 'pult', 'status', 'cost',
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

export function isPrivateTopicChat(state, chatId) {
  return topicsActive(state) && Number.isSafeInteger(chatId) && chatId > 0 && state.privateTopics?.chatId === chatId;
}

export function privateDialogueAddress(state, ctx) {
  if (!isOwnerPrivate(ctx) || !isPrivateTopicChat(state, ctx.chat.id)) return null;
  const threadId = messageThread(ctx);
  return threadId > 1 ? { chatId: ctx.chat.id, threadId } : null;
}

export function commandOf(text) {
  const match = /^\/([a-z0-9_]+)(?:@[\w_]+)?(?:\s|$)/i.exec(String(text || ''));
  return match ? match[1].toLowerCase() : '';
}

export function isManagementCommand(text) {
  return MANAGEMENT_COMMANDS.has(commandOf(text));
}

/** Extra fields that keep a reply in the dialogue topic. General stays unchanged. */
export function topicReplyOptions(threadId) {
  return threadId > 1 ? { message_thread_id: threadId } : {};
}

/** Thread of a callback whose later edit still belongs to the dialogue topic. */
export const DETACHED_THREAD = Symbol.for('msb.detachedTopic');

/** Replies that follow use General, because grammY copies the source thread. */
export function detachToGeneral(ctx) {
  const message = ctx?.message || ctx?.callbackQuery?.message;
  if (!message) return;
  const thread = message.message_thread_id;
  if (Number.isSafeInteger(thread) && thread > 1) ctx[DETACHED_THREAD] = thread;
  message.is_topic_message = false;
  delete message.message_thread_id;
}

export function topicRow(state, threadId) {
  const row = state?.privateTopics?.topics?.[threadId];
  return row && typeof row === 'object' && !Array.isArray(row) ? row : null;
}

export function topicRowForAddress(state, address) {
  if (!isPrivateTopicChat(state, address?.chatId) || !Number.isSafeInteger(address.threadId) || address.threadId <= 1) return null;
  return topicRow(state, address.threadId);
}

export function normalizeLegacyTopicSessions(state) {
  const profile = state.privateTopics;
  const primary = profile?.primaryThreadId;
  if (!topicsActive(state) || !Number.isSafeInteger(primary) || primary <= 1 || !topicRow(state, primary)) return;
  for (const key of Object.keys(profile.topics)) {
    const threadId = Number(key);
    if (!Number.isSafeInteger(threadId) || threadId <= 1 || String(threadId) !== key) continue;
    const row = topicRow(state, threadId);
    // A flat provider field survives /clear and marks the new empty session.
    if (!row || Object.hasOwn(row, 'providerId') || Object.hasOwn(row, 'sessionId')) continue;
    let binding = row.binding;
    if (!binding && threadId === primary) {
      const active = state.extAuthBypass === 'codex' ? state.ccSessionId : undefined;
      const sessionId = isProviderSession(active, 'codex') ? active : state.parkedCcSessions?.codex;
      binding = { providerId: 'codex', sessionId: isProviderSession(sessionId, 'codex') ? sessionId : undefined };
    } else if (!binding && row.codexSession) {
      binding = { ...row.codexSession, providerId: 'codex' };
    }
    if (!binding?.providerId) continue;
    row.providerId = binding.providerId;
    row.project = Object.hasOwn(binding, 'project') ? binding.project ?? null : state.activeProject ?? null;
    if (binding.sessionId) row.sessionId = binding.sessionId;
  }
}

/** The retained pilot metadata applies only to its original, still-bound ID. */
export function legacyTopicBinding(row) {
  const binding = row?.binding || row?.codexSession;
  if (binding && (binding.providerId || 'codex') === row.providerId &&
      (binding.sessionId || undefined) === (row.sessionId || undefined)) return binding;
  return null;
}

export function withTopicSession(state, row) {
  if (!row) return state;
  return {
    ...state, ccSessionId: row.sessionId || undefined,
    ...(row.providerId ? { extAuthBypass: row.providerId === 'claude' ? undefined : row.providerId } : {}),
    ...(Object.hasOwn(row, 'project') ? { activeProject: row.project ?? undefined } : {}),
  };
}

export function topicForSession(state, sessionId) {
  const topics = state?.privateTopics?.topics;
  if (!sessionId || !topics) return null;
  for (const [id, row] of Object.entries(topics)) {
    if (row?.sessionId === sessionId) return { threadId: Number(id), row };
  }
  return null;
}

export function sharedSessionBelongsToTopic(state) {
  return topicsActive(state) && Boolean(topicForSession(state, state.ccSessionId));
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
  const row = topicRowForAddress(state, topic);
  if (!row || (row.generation || 0) !== (topic.generation || 0) || !result?.sessionId) return false;
  row.sessionId = result.sessionId;
  if (result.providerId) row.providerId = result.providerId;
  else if (topic.providerId) row.providerId = topic.providerId;
  if (topic.project) row.project = topic.project;
  delete row.transcriptPending;
  return true;
}

const sameTopicName = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

/** Retain both names before the first Telegram request. */
export function prepareFirstTopicSetup(state, chatId, primaryName, newName, { providerId, project, sourceSessionId }) {
  if (!topicsActive(state) || !Number.isSafeInteger(chatId) || chatId <= 0 ||
      !primaryName || !newName || sameTopicName(primaryName, newName)) return false;
  const profile = state.privateTopics ||= { chatId, topics: {} };
  if ((profile.chatId != null && profile.chatId !== chatId) || profile.pending ||
      profile.firstTopicSetup || openTopicRows(profile).length) return false;
  const sameProject = (state.activeProject ?? null) === project;
  const active = sameProject && selectedSessionProvider(state) === providerId ? state.ccSessionId : undefined;
  const parked = state.parkedCcSessions?.[providerId];
  const sessionId = [active, sameProject || parked === sourceSessionId ? parked : undefined]
    .find(id => isProviderSession(id, providerId) && !topicForSession(state, id));
  const binding = { ...(providerId ? { providerId } : {}), project };
  profile.chatId = chatId;
  profile.firstTopicSetup = [
    { name: primaryName, ...binding, primary: true, ...(sessionId ? { sessionId } : {}) },
    { name: newName, ...binding },
  ];
  return true;
}

/** One in-flight create. A lost Telegram response keeps the name for /topicbind. */
export function reserveTopicCreate(state, chatId, fields, firstSetup = false) {
  if (!topicsActive(state) || !fields?.name) return 'inactive';
  const profile = state.privateTopics ||= { chatId, topics: {} };
  if (profile.chatId && profile.chatId !== chatId) return 'foreign';
  profile.chatId = chatId;
  profile.topics ||= {};
  if (profile.pending) return 'pending';
  if (Boolean(profile.firstTopicSetup) !== firstSetup) return 'setup_pending';
  profile.pending = { name: fields.name, fields: { ...fields }, ...(firstSetup ? { firstSetup: true } : {}) };
  return 'reserved';
}

export function dropTopicPending(state, name) {
  const pending = state.privateTopics?.pending;
  if (!pending || (name && !sameTopicName(pending.name, name))) return false;
  delete state.privateTopics.pending;
  return true;
}

export function bindTopicPending(state, threadId, name) {
  const profile = state.privateTopics;
  const pending = profile?.pending;
  if (!pending || !sameTopicName(pending.name, name)) return { ok: false };
  if (!Number.isSafeInteger(threadId) || threadId <= 1) return { ok: false };
  const setup = pending.firstSetup ? profile.firstTopicSetup : undefined;
  if (pending.firstSetup && !sameTopicName(setup?.[0]?.name, pending.name)) return { ok: false };
  profile.topics ||= {};
  if (profile.topics[threadId]) {
    return { ok: sameTopicName(profile.topics[threadId].name, name) };
  }
  const fields = { ...pending.fields };
  const handoff = fields.handoff || '';
  delete fields.handoff;
  if (setup) {
    if (fields.primary) profile.primaryThreadId = threadId;
    delete fields.primary;
    setup.shift();
    if (!setup.length) delete profile.firstTopicSetup;
  }
  profile.topics[threadId] = fields;
  delete profile.pending;
  return { ok: true, handoff };
}

export function openTopicRows(profile) {
  return Object.entries(profile?.topics || {})
    .map(([id, row]) => ({ threadId: Number(id), name: row?.name || '' }))
    .filter(row => Number.isSafeInteger(row.threadId) && row.threadId > 1 && typeof row.name === 'string' && row.name)
    .sort((a, b) => a.threadId - b.threadId);
}

/** Newest inbound/outbound activity first; missing stamps fall back to newer thread ids. */
export function rankTopicsByActivity(profile) {
  const topics = profile?.topics || {};
  return openTopicRows(profile).sort((a, b) => {
    const left = Number(topics[a.threadId]?.lastActiveAt) || 0;
    const right = Number(topics[b.threadId]?.lastActiveAt) || 0;
    if (right !== left) return right - left;
    return b.threadId - a.threadId;
  });
}

export function routeTopicPicks(profile, limit = 5) {
  const size = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : 5;
  const ranked = rankTopicsByActivity(profile);
  return { picks: ranked.slice(0, size), total: ranked.length, ranked };
}

export function touchTopicActivity(state, threadId, at = Date.now()) {
  const row = topicRow(state, threadId);
  if (!row || !Number.isSafeInteger(threadId) || threadId <= 1 || !Number.isFinite(at)) return false;
  row.lastActiveAt = at;
  return true;
}

export function openTopicsPage(profile, page = 0, focusThreadId) {
  const rows = openTopicRows(profile);
  const size = 8;
  const pages = Math.max(1, Math.ceil(rows.length / size));
  const focus = rows.findIndex(row => row.threadId === focusThreadId);
  const requested = focus < 0 ? page : Math.floor(focus / size);
  const current = Math.max(0, Math.min(Number.isFinite(requested) ? Math.trunc(requested) : 0, pages - 1));
  return { rows: rows.slice(current * size, current * size + size), page: current, pages, total: rows.length };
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
