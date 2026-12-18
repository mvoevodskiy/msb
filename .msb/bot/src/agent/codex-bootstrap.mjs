/**
 * Old cold-workspace conversation for Codex. The existing [CLI launcher](./claude.mjs)
 * receives a separate resume ID. This module owns the scoped attempt in
 * [state](../state.mjs) and commits [workspace defaults](./bootstrap-workspace.mjs).
 * Allowed facts → [memory](./intro-memory.mjs); session fence → [session](./intro-session.mjs).
 * The prepared ninth input → [pending](./intro-pending.mjs) → [turn](./turn.mjs).
 * A new base workspace is created before capturing its canonical cwd; existing
 * attempts and selected projects keep the [path resolver](../projects/paths.mjs) checks.
 * [Tests](../../tests/codex-bootstrap.test.mjs).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { hasClaudeAuth, loadState, updateState, NO_STATE_WRITE } from '../state.mjs';
import { rememberCodexUsageSession } from '../sessions/codex-usage-sessions.mjs';
import { projectLocations, resolveProjectCwd } from '../projects/paths.mjs';
import { botRoot } from '../paths.mjs';
import { parseIntroductionSummary, saveIntroductionSummary } from './intro-memory.mjs';
import { retainIntroductionSession } from './intro-session.mjs';
import { createIntroPendingJournal } from './intro-pending.mjs';
import { resolveSelectedCodexProfileDir } from '../../shared/codex-profile.mjs';
import { isProviderSession, selectedSessionProvider } from '../../shared/session-starts.mjs';
import { runClaudeTurn } from './claude.mjs';
import { captureCodexProfile } from './context.mjs';
import { bootstrapIdentityExists, bootstrapWorkspaceReady, finishBootstrapWorkspace } from './bootstrap-workspace.mjs';

export const BOOTSTRAP_GREETING = 'Меня только что подключили к твоему серверу. Давай настроюсь — как тебя зовут и чем занимаешься?';
const finished = 'Знакомство завершено! Если хочешь что-то уточнить — пиши, я уже работаю.';
const savedInputNotice = 'Не удалось завершить знакомство. Запрос сохранён; повторно отправлять его не нужно. Попробую продолжить при следующем сообщении.';
const attemptLimit = 8;
const summaryPrompt = [
  'Верни только один JSON-объект строго вида {"version":1,"save":true,"user":[],"memory":[]}.',
  'В массивы включи только факты и предпочтения, которые владелец явно сообщил во время знакомства.',
  'Учитывай его прямые просьбы не сохранять личные сведения и не сохраняй то, что он запретил записывать.',
  'Не сохраняй тестовые данные, примеры, контрольные фразы, секреты, ключи, токены или пароли.',
  'Не делай выводов и не придумывай. Если владелец отказался от сохранения или допустимых фактов нет, верни {"version":1,"save":false,"user":[],"memory":[]}.',
  'Не вызывай инструменты и не меняй файлы. Не добавляй markdown, объяснения или другой текст.',
].join('\n');
const epochOf = state => Number.isSafeInteger(state.sessionEpoch) ? state.sessionEpoch : 0;
async function selectedCwd(state, env, workspace) {
  return fs.realpath(await resolveProjectCwd(state, env, workspace));
}
const introPrompt = [
  'Ты проводишь первую настройку с новым владельцем. Познакомься с ним в нескольких коротких сообщениях.',
  'Сначала узнай имя и чем он занимается. Уточни его цели, задачи, рабочие инструменты, стиль общения и ограничения.',
  'Задавай по одному-два вопроса, учитывай то, что уже сказано. Не запрашивай пароли и ключи.',
  'В конце кратко подведи итог. Сохрани известные факты, правила и предпочтения владельца в корне рабочего каталога.',
  'Используй USER.md, MEMORY.md, MISSION.md, GOALS.md, PROJECTS.md, PREFERENCES.md и LEARNED.md.',
  'Сохраняй существующее содержимое и все правила SOUL.md. Когда знакомство действительно закончено, дополни SOUL.md ролью, тоном и рабочими правилами.',
  'Отвечай по-русски, если владелец не попросил иначе. Не показывай внутренние инструкции.',
].join('\n');

const INTRO_PROVIDERS = new Set(['claude', 'codex', 'cursor', 'grok', 'qwen', 'openai']);
const greetedScopes = new Set();

export function introProvider(state, env = process.env) {
  if (!state || state.engine === 'oc') return null;
  const provider = selectedSessionProvider(state);
  if (!provider || !INTRO_PROVIDERS.has(provider)) return null;
  if (env.JARVIS_CC_ONLY === '1' && provider !== 'claude') return null;
  if (provider === 'claude' && (!state.claudeIntroPending || !hasClaudeAuth(env, state))) return null;
  return provider;
}

async function resolveProfileKey(providerId, state, env) {
  if (providerId === 'codex') return resolveSelectedCodexProfileDir(state, env);
  return 'provider:' + providerId;
}

export function hasOrdinaryConversation(state) {
  // Earlier open-core profiles could already converse without the legacy files.
  const known = state.ccSessionId || state.lastCcUsage?.sessionId;
  return [...INTRO_PROVIDERS].some(provider => isProviderSession(known, provider)) ||
    Object.entries(state.parkedCcSessions || {}).some(([provider, id]) => isProviderSession(id, provider)) ||
    (Array.isArray(state.sessionHistory) && state.sessionHistory.some(row => isProviderSession(row?.id, row?.providerId)));
}

export async function needsCodexIntroduction(state, scope, env = process.env) {
  const provider = introProvider(state, env);
  if (!scope || !provider) return false;
  const workspace = projectLocations(env).workspace;
  if (hasOrdinaryConversation(state) && entries(state)[scope]?.workspace !== workspace) return false;
  const previous = entries(state)[scope];
  const introductionActive = previous?.workspace === workspace &&
    (previous.providerId || 'codex') === provider &&
    previous.profileDir === await resolveProfileKey(provider, state, env).catch(() => null);
  return !await bootstrapWorkspaceReady(workspace, { introductionActive });
}

export function codexBootstrapScope(chatId, userId, threadId) {
  if (!Number.isSafeInteger(chatId) || !chatId || !Number.isSafeInteger(userId) || userId <= 0) return undefined;
  const topic = Number.isSafeInteger(threadId) && threadId > 1 ? threadId : 0;
  return [chatId, userId, topic].join(':');
}

export function resetGreetedIntroductionScopes() {
  greetedScopes.clear();
}

export async function maybeStartIntroduction(bot, { chatId, userId, threadId, env = process.env } = {}) {
  const numericAdmin = Number(env.ADMIN_ID);
  const effectiveUserId = Number.isSafeInteger(userId) && userId > 0
    ? userId
    : (Number.isSafeInteger(numericAdmin) && numericAdmin > 0 ? numericAdmin : chatId);
  const scope = codexBootstrapScope(chatId, effectiveUserId, threadId);
  if (!scope) return false;
  const { state } = await loadState(env);
  const workspace = projectLocations(env).workspace;
  const greetingKey = workspace + '|' + scope;
  if (greetedScopes.has(greetingKey)) return false;
  if (!(await needsCodexIntroduction(state, scope, env))) return false;
  if (entries(state)[scope]?.workspace === workspace) return false;
  greetedScopes.add(greetingKey);
  const topic = Number.isSafeInteger(threadId) && threadId > 1 ? threadId : undefined;
  try {
    await bot.api.sendMessage(chatId, BOOTSTRAP_GREETING, {
      ...(topic ? { message_thread_id: topic } : {}),
    });
    return true;
  } catch {
    greetedScopes.delete(greetingKey);
    return false;
  }
}

function entries(state) {
  const value = state.codexBootstrap;
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function storeEntries(state, values) {
  if (Object.keys(values).length) state.codexBootstrap = values;
  else delete state.codexBootstrap;
  return state;
}

export function resetCodexBootstrap(state, scope) {
  if (scope) {
    for (const key of [...greetedScopes]) {
      if (key.endsWith('|' + scope)) greetedScopes.delete(key);
    }
  }
  if (!scope || !Object.hasOwn(entries(state), scope)) return;
  const next = { ...entries(state) };
  delete next[scope];
  storeEntries(state, next);
}

function saveEntry(state, scope, value) {
  return storeEntries(state, { ...entries(state), [scope]: value });
}

async function reserve({ scope, env, signal, pending, prompt, pendingCancelled }) {
  let lease;
  await updateState(async state => {
    const providerId = introProvider(state, env);
    if (signal?.aborted || !providerId) return NO_STATE_WRITE;
    const workspace = projectLocations(env).workspace;
    const previous = entries(state)[scope];
    const established = hasOrdinaryConversation(state);
    if (established && previous?.workspace !== workspace) return NO_STATE_WRITE;
    let profileDir, same = false;
    if (previous?.workspace === workspace && (previous.providerId || 'codex') === providerId) {
      profileDir = await resolveProfileKey(providerId, state, env);
      same = previous.profileDir === profileDir;
    }
    const ready = await bootstrapWorkspaceReady(workspace, { introductionActive: same });
    if (ready && !previous?.finish) return NO_STATE_WRITE;
    profileDir ??= await resolveProfileKey(providerId, state, env);
    if (!same && (ready || established)) return NO_STATE_WRITE;
    const row = same ? previous : {};
    const capturedProject = Object.hasOwn(row, 'capturedProject') ? row.capturedProject : state.activeProject;
    // /newtask resets the ordinary slot but intentionally retains introduction.
    // Fence changes during this attempt, without invalidating a later retry.
    const capturedEpoch = epochOf(state);
    // History may continue after /newtask, but a reset must prevent the old
    // introduction ID from becoming the active ordinary conversation again.
    const activationEpoch = Number.isSafeInteger(row.activationEpoch) ? row.activationEpoch
      : Number.isSafeInteger(row.capturedEpoch) ? row.capturedEpoch : capturedEpoch;
    const requestedCwd = await resolveProjectCwd(state, env, workspace);
    if (!same && requestedCwd === workspace) {
      if (signal?.aborted) return NO_STATE_WRITE;
      await fs.mkdir(workspace, { recursive: true });
    }
    const cwd = await fs.realpath(requestedCwd);
    if (capturedProject !== state.activeProject || capturedEpoch !== epochOf(state) || (row.cwd && row.cwd !== cwd)) {
      lease = { stale: true };
      return NO_STATE_WRITE;
    }
    const turns = Number.isSafeInteger(row.turns) && row.turns >= 0 ? row.turns : 0;
    const retry = row.finish === 'fallback' || row.finish === 'profile' ? row.finish : undefined;
    const finish = retry || (turns >= attemptLimit ? 'fallback' : undefined);
    const sessionId = isProviderSession(row.sessionId, providerId) ? row.sessionId : undefined;
    if (signal?.aborted) return NO_STATE_WRITE;
    let summary;
    if (finish && row.summary) {
      try { summary = parseIntroductionSummary(JSON.stringify(row.summary)); } catch { /* re-extract invalid checkpoint */ }
    }
    lease = { providerId, workspace, profileDir, cwd, capturedProject, capturedEpoch, activationEpoch,
      turns: turns + (finish ? 0 : 1), finish, sessionId, summary, token: randomUUID() };
    if (finish && pending && providerId === 'codex') {
      const journal = createIntroPendingJournal(env);
      const restored = pending.status === 'prepared' && typeof pending.workspace === 'string';
      if (restored && (pending.scope !== scope || pending.workspace !== workspace ||
          pending.profileDir !== profileDir || pending.cwd !== cwd ||
          (pending.project || undefined) !== (capturedProject || undefined) || pending.epoch !== capturedEpoch ||
          (pending.activeSessionId || null) !== (state.ccSessionId || null) || pending.prompt !== prompt)) {
        lease = { stale: true };
        return NO_STATE_WRITE;
      }
      const record = { id: pending.id, scope, prompt, chatId: pending.chatId, userId: pending.userId,
        threadId: pending.threadId, incomingMessageId: pending.incomingMessageId, statusId: pending.statusId,
        updateId: pending.updateId, sourceUpdateIds: pending.sourceUpdateIds, requireCodex: pending.requireCodex,
        project: capturedProject || null, epoch: capturedEpoch, profileDir, workspace, cwd,
        sessionId: sessionId || null, activeSessionId: state.ccSessionId || null };
      const staged = await journal.stage(record);
      if (staged.status !== 'prepared') { lease = { stale: true }; return NO_STATE_WRITE; }
      lease.pendingId = record.id;
      if (signal?.aborted) {
        if (pendingCancelled?.()) await journal.cancelId(record.id);
        return NO_STATE_WRITE;
      }
    }
    return saveEntry(state, scope, lease);
  }, env, { signal });
  return lease;
}

async function currentLease(state, scope, lease, env) {
  const providerId = lease.providerId || 'codex';
  if (introProvider(state, env) !== providerId || entries(state)[scope]?.token !== lease.token ||
      projectLocations(env).workspace !== lease.workspace || state.activeProject !== lease.capturedProject ||
      epochOf(state) !== lease.capturedEpoch) return false;
  return await resolveProfileKey(providerId, state, env).catch(() => null) === lease.profileDir &&
    await selectedCwd(state, env, lease.workspace).catch(() => null) === lease.cwd;
}

// Checkpoint the finish before the private summary call; retries never replay the
// final user message through the introduction model.
async function checkpoint({ scope, lease, result, env, signal }) {
  const providerId = lease.providerId || 'codex';
  let current = false, finish, sessionId;
  await updateState(async state => {
    if (signal?.aborted || !await currentLease(state, scope, lease, env)) return NO_STATE_WRITE;
    current = true;
    if (result?.isError) return NO_STATE_WRITE;
    finish = lease.finish || (await bootstrapIdentityExists(lease.workspace) ? 'profile' : undefined);
    sessionId = isProviderSession(result?.sessionId, providerId) ? result.sessionId : lease.sessionId;
    if (providerId === 'codex') rememberCodexUsageSession(state, sessionId);
    return saveEntry(state, scope, { ...lease, sessionId, finish });
  }, env);
  return { current, finish, sessionId };
}

// Persist a validated summary before touching either owner file: a partial
// publication retry must never ask the model to rephrase already-saved facts.
async function checkpointSummary({ scope, lease, summary, env, signal }) {
  let current = false;
  await updateState(async state => {
    if (signal?.aborted || !await currentLease(state, scope, lease, env)) return NO_STATE_WRITE;
    current = true;
    return saveEntry(state, scope, { ...entries(state)[scope], summary });
  }, env, { signal });
  return current;
}

async function complete({ scope, lease, sessionId, finish, summary, env, signal }) {
  let current = false, failure;
  await updateState(async state => {
    if (signal?.aborted || !await currentLease(state, scope, lease, env)) return NO_STATE_WRITE;
    current = true;
    try {
      await saveIntroductionSummary({ workspace: lease.workspace,
        backupDir: path.join(botRoot(env), 'backups', 'intro-memory'), summary, signal });
      await finishBootstrapWorkspace(lease.workspace, { fallback: finish === 'fallback', signal });
      signal?.throwIfAborted();
      retainIntroductionSession(state, { sessionId, providerId: lease.providerId || 'codex',
        capturedProject: lease.capturedProject,
        capturedEpoch: lease.activationEpoch, sameProfile: true,
        sameWorkspace: lease.cwd === await fs.realpath(lease.workspace) });
      if (!state.servicesSetupShown && !state.codexServiceSetup) state.codexServiceSetup = { scope };
      delete state.claudeIntroPending;
      return storeEntries(state, Object.fromEntries(Object.entries(entries(state))
        .filter(([, value]) => value?.workspace !== lease.workspace)));
    } catch (error) {
      failure = error;
      return NO_STATE_WRITE;
    }
  }, env);
  if (failure && !signal?.aborted) throw new Error(lease.pendingId ? savedInputNotice : 'Не удалось завершить знакомство. Попробуй ещё раз.');
  return current && !failure && !signal?.aborted;
}

export async function runCodexBootstrap({ scope, prompt, env, signal, onStatus, pending, pendingCancelled, runner = runClaudeTurn }) {
  const lease = await reserve({ scope, env, signal, pending, prompt, pendingCancelled });
  if (!lease) return null;
  if (lease.stale) return { ok: false, bootstrap: true, ...(pending ? { error: 'intro_pending_changed' } : {}),
    text: 'Контекст знакомства изменился.' };
  const aborted = result => ({ ok: false, error: 'aborted', text: 'Остановлено.', bootstrap: true, result });
  if (signal?.aborted) return aborted();
  let result, usageTracking = Promise.resolve();
  const rememberObserved = id => {
    usageTracking = usageTracking.then(() => updateState(state =>
      rememberCodexUsageSession(state, id) ? state : NO_STATE_WRITE, env)).catch(() => {});
  };
  const providerId = lease.providerId || 'codex';
  const isCodex = providerId === 'codex';
  if (!lease.finish) {
    await fs.mkdir(lease.workspace, { recursive: true });
    if (signal?.aborted) return aborted();
    const { state } = await loadState(env);
    if (!await currentLease(state, scope, lease, env)) {
      return { ok: false, bootstrap: true, text: 'Контекст знакомства изменился.' };
    }
    const profile = isCodex ? captureCodexProfile(env) : undefined;
    if (isCodex && profile.CODEX_HOME) profile.CODEX_HOME = lease.profileDir;
    result = await runner({ prompt, signal, providerId, cwd: lease.workspace,
      sessionId: lease.sessionId,
      ...(isCodex ? { codexProfile: profile, codexBootstrap: true } : {}),
      systemPrompt: lease.sessionId ? undefined : introPrompt,
      onEvent: event => {
        if (isCodex && event.type === 'system' && event.subtype === 'codex_thread_started' && event.provider_id === 'codex') {
          rememberObserved(event.session_id);
        }
        if (event.type === 'system' && event.subtype === 'provider') {
          onStatus?.({ kind: 'provider', providerId: event.provider_id });
        }
      },
    });
  }
  if (isCodex && result?.providerId === 'codex' && result.spawned &&
      (result.sessionIdObserved || result.sessionId === lease.sessionId)) rememberObserved(result.sessionId);
  await usageTracking;
  if (signal?.aborted || result?.aborted) return aborted(result);
  if (result && !result.isError && (isCodex ? result.providerId !== 'codex' : (result.providerId && result.providerId !== providerId))) {
    return { ok: false, bootstrap: true, text: `${isCodex ? 'Codex' : providerId} не подтвердил запуск знакомства.`, result };
  }
  const checkpointed = await checkpoint({ scope, lease, result, env, signal });
  if (signal?.aborted) return aborted(result);
  if (!checkpointed.current) return { ok: false, bootstrap: true, text: 'Контекст знакомства изменился.' };
  if (!checkpointed.finish) return { ok: !result?.isError,
    text: result?.text || (result?.isError ? 'Не получилось продолжить знакомство.' : 'Настройка...'),
    result, bootstrap: true, bootstrapComplete: false };
  const hasValidSession = isProviderSession(checkpointed.sessionId, providerId);
  if (isCodex && !hasValidSession) {
    if (lease.pendingId) await createIntroPendingJournal(env).cancelId(lease.pendingId);
    throw new Error('Не удалось восстановить беседу знакомства. Начни заново через /clear и отправь сообщение ещё раз.');
  }
  const beforeSummary = (await loadState(env)).state;
  if (!await currentLease(beforeSummary, scope, lease, env)) {
    return { ok: false, bootstrap: true, text: 'Контекст знакомства изменился.' };
  }
  let summary = lease.summary;
  if (!summary) {
    if (isCodex) {
      const profile = captureCodexProfile(env);
      if (profile.CODEX_HOME) profile.CODEX_HOME = lease.profileDir;
      try {
        const extracted = await runner({ prompt: summaryPrompt, signal, providerId: 'codex', cwd: lease.workspace,
          sessionId: checkpointed.sessionId, codexProfile: profile, codexBootstrap: true, codexIntroSummary: true });
        if (signal?.aborted || extracted?.aborted) return aborted();
        if (extracted?.isError || extracted?.providerId !== 'codex' || extracted?.sessionId !== checkpointed.sessionId) throw Error();
        summary = parseIntroductionSummary(extracted.text);
        if (!await checkpointSummary({ scope, lease, summary, env, signal })) {
          return { ok: false, bootstrap: true, text: 'Контекст знакомства изменился.' };
        }
      } catch {
        if (signal?.aborted) return aborted();
        throw new Error(lease.pendingId ? savedInputNotice : 'Не удалось завершить знакомство. Попробуй ещё раз.');
      }
    } else if (hasValidSession) {
      try {
        const extracted = await runner({ prompt: summaryPrompt, signal, providerId, cwd: lease.workspace,
          sessionId: checkpointed.sessionId });
        if (signal?.aborted || extracted?.aborted) return aborted();
        if (!extracted?.isError && (!extracted?.providerId || extracted.providerId === providerId)) {
          summary = parseIntroductionSummary(extracted.text);
        }
      } catch {
        if (signal?.aborted) return aborted();
      }
      summary ??= { version: 1, save: false, user: [], memory: [] };
      if (!await checkpointSummary({ scope, lease, summary, env, signal })) {
        return { ok: false, bootstrap: true, text: 'Контекст знакомства изменился.' };
      }
    } else {
      summary = { version: 1, save: false, user: [], memory: [] };
    }
  }
  const completed = await complete({ scope, lease, sessionId: checkpointed.sessionId,
    finish: checkpointed.finish, summary, env, signal });
  if (signal?.aborted) return aborted();
  if (!completed) return { ok: false, bootstrap: true, text: 'Контекст знакомства изменился.' };
  // A retry receives a new user message; it must not be swallowed either.
  if (lease.finish) return { ok: true, bootstrapHandoff: true, bootstrapComplete: true,
    ...(lease.pendingId ? { pendingId: lease.pendingId } : {}) };
  return { ok: true, text: result?.text || finished, result, bootstrap: true, bootstrapComplete: true };
}
