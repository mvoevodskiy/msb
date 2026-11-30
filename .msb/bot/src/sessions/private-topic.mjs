/**
 * A registered private Telegram topic owns one Codex resume slot in the bot's
 * [state](../state.mjs). The [foreground runner](../agent/turn.mjs) reserves
 * and completes it inside state transactions. The primary alias uses the
 * existing owner conversation. [Native protocol checks](../../tests/private-topic-sessions.test.mjs).
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { resolveCodexProfileDir } from '../../shared/codex-profile.mjs';
import { isProviderSession } from '../../shared/session-starts.mjs';
import { isCodexSelected } from '../engines/codex-active.mjs';
import { resolveProjectCwd } from '../projects/paths.mjs';
import { rememberCodexUsageSession } from './codex-usage-sessions.mjs';

export function privateTopicRoute(state, address) {
  const config = state.privateTopics;
  if (state.privateTopicPilot !== true || !address || !config || config.chatId !== address.chatId) return 'ordinary';
  const id = address.threadId ?? 1;
  if (id === 1 || id === config.primaryThreadId) return 'ordinary';
  const topic = config.topics?.[id];
  return Number.isSafeInteger(id) && id > 1 && topic && typeof topic === 'object' && !Array.isArray(topic)
    ? 'separate' : 'unknown';
}

// Even a stale or duplicated registry entry must never grant access to the
// primary conversation (including an inactive one) or another topic's slot.
function belongsElsewhere(state, threadId, sessionId) {
  return state.ccSessionId === sessionId || state.parkedCcSessions?.codex === sessionId ||
    (Array.isArray(state.sessionHistory) && state.sessionHistory.some(row => row?.id === sessionId)) ||
    Object.entries(state.privateTopics.topics).some(([id, row]) =>
      id !== String(threadId) && row?.codexSession?.sessionId === sessionId);
}

async function resolveTopicSession(state, address, env, workspace) {
  const cwd = await fs.realpath(await resolveProjectCwd(state, env, workspace));
  const selectedProfile = resolveCodexProfileDir(cwd, env);
  const existingProfile = await fs.realpath(selectedProfile).catch(error => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  const row = state.privateTopics.topics[address.threadId], saved = row.codexSession;
  const sessionId = existingProfile && saved?.cwd === cwd && saved.profileDir === existingProfile && isProviderSession(saved.sessionId, 'codex') &&
    !belongsElsewhere(state, address.threadId, saved.sessionId) ? saved.sessionId : undefined;
  return { cwd, profileDir: existingProfile ?? selectedProfile, sessionId };
}

/** Read-only /status lookup. Display only the ID that the next topic turn could resume. */
export async function readPrivateTopicSessionId(state, address, env = process.env) {
  if (privateTopicRoute(state, address) !== 'separate' || !isCodexSelected(state) ||
      env.JARVIS_CC_ONLY === '1' || !state.privateTopics.topics[address.threadId].codexSession) return undefined;
  try {
    return (await resolveTopicSession(state, address, env)).sessionId;
  } catch {
    return undefined; // A missing or inaccessible project/profile has no verifiable current ID.
  }
}

export async function reservePrivateTopicTurn(state, address, env, workspace) {
  const scope = await resolveTopicSession(state, address, env, workspace);
  const token = randomUUID();
  state.privateTopics.topics[address.threadId].pendingCodexTurn = token;
  return { chatId: address.chatId, threadId: address.threadId, token, ...scope, project: state.activeProject };
}

export function privateTopicTurnCurrent(state, turn) {
  return privateTopicRoute(state, turn) === 'separate' && state.activeProject === turn.project &&
    state.privateTopics.topics[turn.threadId].pendingCodexTurn === turn.token;
}

/** Save only an observed successful native ID, even when Codex was parked during the turn. */
export function savePrivateTopicSession(state, turn, result) {
  if (!privateTopicTurnCurrent(state, turn) || result.providerId !== 'codex' || !result.sessionIdObserved ||
      !isProviderSession(result.sessionId, 'codex') || (turn.sessionId && result.sessionId !== turn.sessionId) ||
      belongsElsewhere(state, turn.threadId, result.sessionId)) return false;
  const row = state.privateTopics.topics[turn.threadId];
  row.codexSession = { sessionId: result.sessionId, cwd: turn.cwd, profileDir: turn.profileDir };
  delete row.pendingCodexTurn;
  rememberCodexUsageSession(state, result.sessionId);
  return true;
}

export function releasePrivateTopicTurn(state, turn) {
  const row = state.privateTopics?.chatId === turn.chatId && state.privateTopics.topics?.[turn.threadId];
  if (!row || row.pendingCodexTurn !== turn.token) return false;
  delete row.pendingCodexTurn;
  return true;
}
