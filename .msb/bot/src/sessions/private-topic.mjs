/**
 * Private Telegram registry and scoped native resume slots. The [runner](../agent/turn.mjs)
 * fences reservations in the same [state](../state.mjs) update as the output.
 * General and the named primary resolve one row. Old Codex slots migrate lazily.
 * [Checks](../../tests/private-topic-sessions.test.mjs).
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { resolveCodexProfileDir } from '../../shared/codex-profile.mjs';
import { isProviderSession, releaseFirstSession } from '../../shared/session-starts.mjs';
import { botRoot } from '../paths.mjs';
import { resolveProjectCwd } from '../projects/paths.mjs';
import { rememberCodexUsageSession } from './codex-usage-sessions.mjs';

const providers = { codex: 'Codex', cursor: 'Cursor', openai: 'OpenAI-совместимый' };
export function topicProviderLabel(provider, model) {
  if (typeof model === 'string' && /(?:^|[\/._-])grok(?:$|[._-])/i.test(model)) return 'Grok';
  return model || (Object.hasOwn(providers, provider) ? providers[provider] : provider);
}
export function canBindTopicProvider(provider, env = process.env) {
  return env.JARVIS_CC_ONLY !== '1' && Object.hasOwn(providers, provider);
}
export async function topicProviderChoice(state, readModel, env = process.env) {
  const providerId = state.extAuthBypass;
  if (state.engine === 'oc' || !canBindTopicProvider(providerId, env)) return null;
  const preferences = providerId === 'codex' ? null : await readModel?.(providerId);
  const model = typeof preferences === 'string' ? preferences : preferences?.model;
  const endpoint = preferences?.endpoint;
  return { providerId, project: state.activeProject ?? null,
    ...(typeof model === 'string' && model.trim() ? { model } : {}),
    ...(endpoint ? {endpoint} : {}) };
}

function checkedProfile(state, address) {
  const p = state.privateTopics;
  return state.privateTopicPilot === true && address && p?.chatId === address.chatId ? p : null;
}

export function privateTopicRoute(state, address) {
  const config = checkedProfile(state, address);
  if (!config) return 'ordinary';
  const id = address.threadId ?? 1;
  if (id === 1 || id === config.primaryThreadId) return 'ordinary';
  const topic = config.topics?.[id];
  return Number.isSafeInteger(id) && id > 1 && topic && typeof topic === 'object' && !Array.isArray(topic)
    ? 'separate' : 'unknown';
}

export function privateTopicEntry(state, address) {
  const profile = checkedProfile(state, address);
  if (!profile?.primaryThreadId || privateTopicRoute(state, address) === 'unknown') return null;
  const id = (address.threadId ?? 1) === 1 ? profile.primaryThreadId : address.threadId;
  const row = profile.topics?.[id];
  return row ? { id, row, profile, primary: id === profile.primaryThreadId } : null;
}

export function primaryProviderSession(state, providerId) {
  if (state.extAuthBypass === providerId && isProviderSession(state.ccSessionId, providerId)) return state.ccSessionId;
  const parked = state.parkedCcSessions?.[providerId];
  return isProviderSession(parked, providerId) ? parked : undefined;
}

export function privateTopicBinding(state, entry) {
  if (!entry) return null;
  if (entry.row.binding) return entry.row.binding;
  const legacy = entry.primary ? { sessionId: primaryProviderSession(state, 'codex') } : entry.row.codexSession;
  // The old wizard required Codex. Keep a cold primary in the onboarding route.
  if (entry.primary && !isProviderSession(legacy.sessionId, 'codex')) return null;
  return { providerId: 'codex', project: state.activeProject ?? null, ...legacy };
}

export function projectTopicState(state, address) {
  const binding = privateTopicBinding(state, privateTopicEntry(state, address));
  if (!binding) return state;
  return { ...state, engine: 'cc', activeProject: binding.project || undefined,
    extAuthBypass: binding.providerId, ccSessionId: binding.sessionId || undefined };
}

export function privateTopicIdUsed(state, entry, provider, sessionId) {
  const other = Object.entries(entry.profile.topics).some(([id, row]) => id !== String(entry.id) &&
    (row.binding?.sessionId === sessionId || row.codexSession?.sessionId === sessionId));
  return other || (!entry.primary && (
    state.ccSessionId === sessionId || state.parkedCcSessions?.[provider] === sessionId ||
    (Array.isArray(state.sessionHistory) && state.sessionHistory.some(row => row?.id === sessionId))));
}

async function scopeBinding(state, entry, binding, env, workspace) {
  const cwd = await fs.realpath(await resolveProjectCwd({ ...state, activeProject: binding.project || undefined }, env, workspace));
  const expected = binding.providerId === 'codex' ? resolveCodexProfileDir(cwd, env) : botRoot(env);
  const profileDir = await fs.realpath(expected).catch(error => {
    if (error.code === 'ENOENT' && !binding.sessionId) return expected;
    throw error;
  });
  if ((binding.cwd && binding.cwd !== cwd) || (binding.profileDir && binding.profileDir !== profileDir)) {
    throw Error('topic_scope_changed');
  }
  if (binding.sessionId && (!isProviderSession(binding.sessionId, binding.providerId) ||
      (!entry.primary && privateTopicIdUsed(state, entry, binding.providerId, binding.sessionId)))) throw Error('topic_session_conflict');
  return { ...binding, cwd, profileDir };
}

export async function readPrivateTopicScope(state, address, env = process.env) {
  const entry = privateTopicEntry(state, address);
  const binding = privateTopicBinding(state, entry);
  if (!binding?.sessionId || !canBindTopicProvider(binding.providerId, env)) return undefined;
  try { return await scopeBinding(state, entry, binding, env); }
  catch { return undefined; }
}

export async function readPrivateTopicSessionId(state, address, env = process.env) {
  return (await readPrivateTopicScope(state, address, env))?.sessionId;
}

export async function reservePrivateTopicTurn(state, address, env, workspace) {
  const entry = privateTopicEntry(state, address);
  const binding = privateTopicBinding(state, entry);
  if (!binding) return null;
  if (!canBindTopicProvider(binding.providerId, env)) throw Error('topic_provider');
  const scope = await scopeBinding(state, entry, binding, env, workspace);
  const token = randomUUID();
  entry.row.binding = scope;
  entry.row.pendingTopicTurn = token;
  delete entry.row.pendingCodexTurn;
  return { ...scope, chatId: address.chatId, threadId: entry.id, primary: entry.primary,
    generation: entry.row.generation || 0, token };
}

export function privateTopicTurnCurrent(state, turn) {
  const entry = privateTopicEntry(state, turn);
  return Boolean(entry && entry.row.binding?.providerId === turn.providerId && entry.row.pendingTopicTurn === turn.token);
}

export function savePrivateTopicSession(state, turn, result) {
  if (!privateTopicTurnCurrent(state, turn) || result.providerId !== turn.providerId || !result.sessionIdObserved ||
      !isProviderSession(result.sessionId, turn.providerId) || (turn.sessionId && result.sessionId !== turn.sessionId)) return false;
  const entry = privateTopicEntry(state, turn);
  if ((!entry.primary || !turn.sessionId) && privateTopicIdUsed(state, entry, turn.providerId, result.sessionId)) return false;
  const row = entry.row;
  row.binding.sessionId = result.sessionId;
  const reportedModel = typeof result.model === 'string' ? result.model.trim() : '';
  if (turn.providerId !== 'codex' && !row.binding.model && reportedModel && reportedModel !== 'ext/' + turn.providerId) {
    row.binding.model = reportedModel;
  }
  row.revision = (row.revision || 0) + 1;
  delete row.pendingTopicTurn;
  if (turn.providerId === 'codex') {
    const { sessionId, cwd, profileDir } = row.binding;
    if (!entry.primary) row.codexSession = { sessionId, cwd, profileDir };
    rememberCodexUsageSession(state, sessionId);
  }
  if (entry.primary) mirrorPrimarySession(state, turn.providerId, result.sessionId);
  return true;
}

/** Keep the pre-pilot foreground ID readable by old releases and background code. */
export function mirrorPrimarySession(state, providerId, sessionId) {
  if (state.engine !== 'oc' && state.extAuthBypass === providerId) {
    if (sessionId) state.ccSessionId = sessionId;
    else delete state.ccSessionId;
  } else {
    const parked = state.parkedCcSessions || {};
    if (sessionId) state.parkedCcSessions = { ...parked, [providerId]: sessionId };
    else if (Object.hasOwn(parked, providerId)) delete parked[providerId];
  }
}

export function clearPrivateTopicSession(state, address) {
  const entry = privateTopicEntry(state, address);
  const binding = privateTopicBinding(state, entry);
  if (!entry || !binding) return false;
  entry.row.binding = { providerId: binding.providerId, project: binding.project ?? null,
    ...(binding.model ? { model: binding.model } : {}), ...(binding.endpoint ? {endpoint:binding.endpoint} : {}) };
  entry.row.revision = (entry.row.revision || 0) + 1;
  entry.row.generation = (entry.row.generation || 0) + 1;
  delete entry.row.recentTurns;
  delete entry.row.historyStart;
  for (const transfer of Object.values(entry.profile.transfers || {})) {
    if (transfer.phase === 'delivered' || (transfer.source.threadId !== entry.id && transfer.target?.threadId !== entry.id)) continue;
    transfer.phase = 'cancelled';
    delete transfer.summary;
    delete transfer.attempt;
  }
  delete entry.row.codexSession;
  delete entry.row.pendingCodexTurn;
  delete entry.row.pendingTopicTurn;
  if (entry.primary) {
    const provider = binding.providerId, token = state.pendingCcSessionStarts?.[provider];
    if (token) releaseFirstSession(state, { provider, token });
    if (state.extAuthBypass === provider && state.engine !== 'oc') {
      state.sessionEpoch = (state.sessionEpoch || 0) + 1;
      delete state.lastCcUsage;
    }
    mirrorPrimarySession(state, provider);
  }
  return true;
}

export function releasePrivateTopicTurn(state, turn) {
  const row = state.privateTopics?.chatId === turn.chatId && state.privateTopics.topics?.[turn.threadId];
  if (!row || row.pendingTopicTurn !== turn.token) return false;
  delete row.pendingTopicTurn;
  return true;
}
