import {
  hasClaudeAuth,
  loadState,
  NO_STATE_WRITE,
  resolveEffort,
  resolveModel,
  resolvePermMode,
  updateState,
} from '../state.mjs';
import { readClaudeVersion } from './claude-version.mjs';
import { claudeAutoTurnModel } from './models.mjs';
import { runClaudeTurn } from './claude.mjs';
import { introProvider, runCodexBootstrap } from './codex-bootstrap.mjs';
import { createIntroPendingJournal } from './intro-pending.mjs';
import { introductionPendingCurrent } from './intro-pending-scope.mjs';
import { readClaudeQuotaEvent, saveClaudeQuota } from './claude-quota.mjs';
import { runOpenClawTurn } from './openclaw-turn.mjs';
import { conversationalModePrompt } from './mode-prompt.mjs';
import { capturedCodexIsSleeping } from '../engines/codex-sleep.mjs';
import { projectLocations, projectPath, resolveProjectCwd } from '../projects/paths.mjs';
import { isLocalReminderEngine } from '../autonomy/reminder-policy.mjs';
import { openClawTaskMaintenancePrompt, reminderPrompt } from '../autonomy/reminder-protocol.mjs';
import { buildSystemPrompt, buildSystemPromptSections } from './system-prompt.mjs';
import { resolveCommitPolicy } from './work-settings.mjs';
import { takeTopicResults } from '../bots/delegation.mjs';
import { buildContextDelta, forgetLedger, ledgerEntry, recordLedger, sectionHashes } from './context-ledger.mjs';
import { getProvider } from '../providers/providers.mjs';
import { botDir } from '../providers/paths.mjs';
import { captureCodexProfile, readSessionContext } from './context.mjs';
import { selectedSessionProvider, claimFirstSession, releaseFirstSession } from '../../shared/session-starts.mjs';
import {applySessionResult,beginClaudeResumeRecovery} from './session-result.mjs';
import {rememberCodexUsageSession} from '../sessions/codex-usage-sessions.mjs';
import {legacyTopicBinding,sharedSessionBelongsToTopic,topicNativeSession,topicProjects,topicRowForAddress,topicSessionScope,withTopicSession} from '../sessions/topic.mjs';
import { readTopicTranscriptTail } from '../telegram/topic-native.mjs';
import {canResumeTopic,TOPIC_RESUME_ERROR} from '../sessions/topic-scope.mjs';
import {captureSkillInstallTarget} from '../skills/install-target.mjs';
import {portableInstructions} from '../skills/portable.mjs';
import {skillInstallPrompt} from '../skills/install-protocol.mjs';
import {prepareMcpLaunch} from '../mcp/launch.mjs';
import {captureMcpInstallTarget} from '../mcp/managed.mjs';
import {mcpInstallPrompt} from '../mcp/install-protocol.mjs';
import {nativeMcpScope} from '../../shared/mcp-native-scope.mjs';
import { supportsSteer } from './steer-support.mjs';
import { loadStore } from '../providers/store.mjs';
import { chooseTurnModel, isModelUnavailableError, markModelUnavailable, recordLastTurnModel, supervisesModel } from '../providers/model-select.mjs';

/** Retries on another model after a "model unavailable" error, per turn. */
export const MODEL_RETRIES = 2;

// telegram/bot.mjs captures this before collecting media. Recheck inside the turn lock.
export function batchProvider(state, env = process.env) {
  const id = selectedSessionProvider(state);
  if (state.engine === 'oc' || (env.JARVIS_CC_ONLY === '1' && id !== 'claude')) return null;
  return id;
}

export function supportsCodexAttachments(state, env = process.env) {
  return batchProvider(state,env) === 'codex';
}

/**
 * runAgentTurn: prompt/signal → выбранный CLI → результат и guarded session/usage.
 * Вызывают [Telegram](../telegram/bot.mjs) и [autonomy](../autonomy/scheduler.mjs).
 * Cold owner Codex introduction → [bootstrap](./codex-bootstrap.mjs), before ordinary session reservation.
 * Interval admission → saved spend and [captured Codex pause](../engines/codex-sleep.mjs) before first-session reservation;
 * deferred result is consumed by [scheduler](../autonomy/scheduler.mjs), not sent to Telegram.
 * A prepared ninth input is claimed through [pending](./intro-pending.mjs) after the
 * captured profile/project [scope check](./intro-pending-scope.mjs), before launch.
 * OpenClaw ordinary turn → [named acpx](./openclaw-turn.mjs), before Claude auth.
 * Аргументы/stream/abort → [runClaudeTurn](./claude.mjs) → существующий PATH shim;
 * native dispatch → [provider runner](../../../../.msb/bot/src/providers/shim/run-turn.mjs).
 * Captured project cwd → [projects](../projects/paths.mjs); base context stays global.
 * Контекст → [system prompt](./system-prompt.mjs), [Codex rollout](./context.mjs),
 * [Claude input and compact threshold](./claude-context.mjs).
 * Native Claude quota event → [account snapshot](./claude-quota.mjs), independent of the session result.
 * Ordinary owner turn → [reminder protocol](../autonomy/reminder-protocol.mjs) when enabled.
 * Skill install [target](../skills/install-target.mjs)/[protocol](../skills/install-protocol.mjs) captured with provider snapshot, final execution belongs to Telegram.
 * Managed MCP credentials/config → [launch](../mcp/launch.mjs); captured ADD_MCP
 * target → [Telegram installation](../telegram/install-markers.mjs).
 * владелец записи сессии → [result transaction](./session-result.mjs) / [state](../state.mjs),
 * [first-start token](../../shared/session-starts.mjs), [description ledger](../sessions/ledger.mjs).
 * A dialogue topic resumes its own native id ([registry](../sessions/topic.mjs)), not the last General pointer.
 * Native Claude rejected resume uses the same launch and one new reservation.
 * Optional foreground steering (Codex/Claude/Cursor/Grok) → [steer support](./steer-support.mjs),
 * [control pipe](./steer-channel.mjs) or Claude stdin; fenced by captured provider/session/project.
 * Partial failure telemetry is for delivery. Terminal notices carry no model actions.
 * Проверки: [polling/session fences](../../tests/turn-lifecycle.test.mjs),
 * [provider isolation](../../../../.msb/bot/src/providers/tests/reference/provider-switch.test.mjs),
 * [project cwd](../../tests/project-execution.test.mjs), [project races](../../tests/project-races.test.mjs).
 */
export async function runAgentTurn({
  prompt,
  signal,
  onStatus,
  onSteerReady,
  autonomy = false,
  isAutoTurn = false,
  reminderOwner = 0,
  checkSavedCodex,
  checkSavedCursor,
  bootstrapScope,
  introPending,
  introPendingCancelled,
  onIntroPendingClaimed,
  onIntroPendingLaunched,
  requireCodex = false,
  attachmentProvider,
  intervalShouldDefer,
  telegramTopic,
  env = process.env,
} = {}) {
  const aborted = () => ({ ok: false, error: 'aborted', text: 'Остановлено.' });
  if (signal?.aborted) return aborted();
  let bootstrapComplete = false;
  let pendingId = introPending?.status === 'prepared' ? introPending.id : undefined;
  if (pendingId) { bootstrapComplete = true; if ((introPending?.providerId || 'codex') === 'codex') requireCodex = true; }
  const changed = {ok:false,error:'provider_changed',text:'Движок сменился. Отправь вложение заново.'};
  if (attachmentProvider && bootstrapScope) {
    const {state:current} = await loadState(env);
    if (batchProvider(withTopicSession(current,topicRowForAddress(current,telegramTopic)),env) !== attachmentProvider) return changed;
  }
  if (bootstrapScope && !autonomy && !isAutoTurn) {
    const introduction = await runCodexBootstrap({ scope: bootstrapScope, prompt, env, signal, onStatus,
      pending: introPending, pendingCancelled: introPendingCancelled });
    if (introduction?.bootstrapHandoff) {
      // The already-prepared owner input must pass the normal runner exactly once.
      bootstrapComplete = introduction.bootstrapComplete === true;
      pendingId = introduction.pendingId || pendingId;
      const curState = (await loadState(env)).state;
      if (introProvider(curState, env) === 'codex') requireCodex = true;
    } else if (introduction) return introduction;
  }
  let state, boundTopic, firstSession, baseWorkspace, contextNow, skillInstall, mcpInstall, mcp, pendingClaimed, pendingWait;
  let intervalDeferred = false;
  const agentSwitchedAt = telegramTopic ? (await loadStore(env).catch(() => null))?.switchedAt || 0 : 0;
  const isInterval = autonomy && typeof intervalShouldDefer === 'function';
  await updateState(async s => {
    boundTopic = topicRowForAddress(s, telegramTopic);
    // Older private turns could leave their ID in the shared resume slot.
    const detached = !telegramTopic && sharedSessionBelongsToTopic(s);
    if (detached) {
      if (s.lastCcUsage?.sessionId === s.ccSessionId) delete s.lastCcUsage;
      delete s.ccSessionId;
    }
    state = withTopicSession({ ...s, ...(agentSwitchedAt ? { agentSwitchedAt } : {}) }, boundTopic);
    if (telegramTopic && !boundTopic) return NO_STATE_WRITE;
    if (isInterval) {
      if (s.costPaused || signal?.aborted || intervalShouldDefer() || await capturedCodexIsSleeping(state, env) ||
          signal?.aborted || intervalShouldDefer()) {
        intervalDeferred = true;
        return NO_STATE_WRITE;
      }
    }
    if (attachmentProvider && batchProvider(state,env) !== attachmentProvider) return NO_STATE_WRITE;
    if (requireCodex && !supportsCodexAttachments(state, env)) return NO_STATE_WRITE;
    if (pendingId) {
      if (signal?.aborted) return NO_STATE_WRITE;
      if (s.pendingCcSessionStarts?.codex) { pendingWait = true; return NO_STATE_WRITE; }
      const journal = createIntroPendingJournal(env);
      const pending = (await journal.list()).find(item => item.id === pendingId);
      if (!pending || !await introductionPendingCurrent(pending, s, env) || signal?.aborted) return NO_STATE_WRITE;
      pendingClaimed = await journal.claim(pendingId);
      if (!pendingClaimed) return NO_STATE_WRITE;
      onIntroPendingClaimed?.();
    }
    skillInstall=captureSkillInstallTarget(state,env);
    if(!autonomy)mcpInstall=captureMcpInstallTarget(state,env);
    baseWorkspace = projectLocations(env).workspace;
    contextNow = Date.now();
    if (telegramTopic || signal?.aborted || !hasClaudeAuth(env, s) || s.engine === 'oc' || s.ccSessionId) return NO_STATE_WRITE;
    firstSession = claimFirstSession(s);
    return firstSession || detached ? s : NO_STATE_WRITE;
  }, env);
  try {
  if (signal?.aborted) return aborted();
  if (telegramTopic && !boundTopic) {
    return { ok: false, error: 'topic_unknown', text: 'Тема не привязана к сессии. Открой /sessions в Управлении.' };
  }
  if (intervalDeferred || (autonomy && typeof intervalShouldDefer === 'function' && intervalShouldDefer())) {
    return { ok: false, intervalDeferred: true };
  }
  if (attachmentProvider && batchProvider(state,env) !== attachmentProvider) return changed;
  if (pendingId && !pendingClaimed) return pendingWait
    ? { ok: false, error: 'intro_pending_wait', text: 'Запрос сохранён. Дождусь завершения текущего хода и продолжу при следующем сообщении; повторно отправлять запрос не нужно.' }
    : { ok: false, error: 'intro_pending_changed',
      text: 'Контекст предыдущего запроса изменился. Проверь выбранную беседу и отправь сообщение заново.' };
  if (requireCodex && !supportsCodexAttachments(state, env)) {
    return { ok: false, error: 'provider_changed', text: 'Движок сменился. Выбери Codex и отправь вложение заново.' };
  }
  if(state.engine==='oc' && !autonomy){
    const cwd=await resolveProjectCwd(state,env,baseWorkspace);
    if(signal?.aborted)return aborted();
    const reminderRail = reminderOwner && !isAutoTurn ? 'oc' : undefined;
    const maintenance = reminderRail ? await openClawTaskMaintenancePrompt(state, env, reminderOwner) : '';
    const extra = [skillInstallPrompt(skillInstall), maintenance].filter(Boolean).join('\n\n');
    const systemPrompt=await buildSystemPrompt({env,workspace:baseWorkspace,cwd,timezone:state.timezone || 'UTC',
      now:contextNow,extra,userText:prompt,commitPolicy:resolveCommitPolicy(state)});
    const result=await runOpenClawTurn({state,prompt,systemPrompt,cwd,env,signal,onStatus});
    return {...result,cwd,skillInstall,...(reminderRail ? {reminderRail} : {})};
  }
  if (!hasClaudeAuth(env, state)) {
    return {
      ok: false,
      error: 'setup',
      text: 'AI ещё не подключён. Открой /start → «🔌 Подключение» или задай CLAUDE_CODE_OAUTH_TOKEN.',
    };
  }

  if (state.engine === 'oc') {
    return {
      ok: false,
      error: 'engine_oc',
      text: 'Движок OpenClaw в open-core пока не реализован. Переключись на Claude Code в настройках.',
    };
  }

  const topicGeneration = boundTopic?.generation || 0;
  let resumeId = state.ccSessionId || undefined;
  const cwd = await resolveProjectCwd(state, env, baseWorkspace);
  // A topic keeps one native session per agent; a session created for another
  // project set or working directory is not resumed ([topics](../sessions/topic.mjs)).
  const topicProvider = state.extAuthBypass || 'claude';
  const topicProjectList = boundTopic ? topicProjects(boundTopic, state.activeProject ?? null) : [];
  const topicScope = boundTopic ? topicSessionScope({ projects: topicProjectList, cwd }) : undefined;
  let freshTopicSession = false;
  if (boundTopic) {
    const native = topicNativeSession(boundTopic, topicProvider);
    if (resumeId && native?.scope && native.scope !== topicScope) {
      resumeId = undefined;
      state = { ...state, ccSessionId: undefined };
    }
    freshTopicSession = !resumeId && Boolean(boundTopic.sessionId || boundTopic.nativeSessions);
  }
  const topicView = boundTopic ? { ...boundTopic, providerId: topicProvider, sessionId: resumeId } : null;
  if (boundTopic && !await canResumeTopic(state, topicView, telegramTopic.threadId, cwd, env)) {
    return { ok: false, error: 'topic_binding', text: TOPIC_RESUME_ERROR };
  }
  if (signal?.aborted) return aborted();
  const providerId = state.extAuthBypass || 'claude';
  const providerStore = await loadStore(env).catch(() => null);
  if (providerStore && (providerStore.disabled || []).includes(providerId)) {
    return {
      ok: false,
      error: 'provider_disabled',
      text: 'Это подключение выключено. Включи его в /settings → «🔌 Подключения».',
    };
  }
  const isCodex = providerId === 'codex';
  const cliVersion = providerId === 'claude' ? await readClaudeVersion(env) : undefined;
  // The Codex adapter owns its preferences. The shared CLI envelope must not
  // turn an old Claude model into an explicit Codex override.
  const selectedModel = isCodex ? undefined : resolveModel(state);
  const model = isAutoTurn && providerId === 'claude'
    ? claudeAutoTurnModel(selectedModel, state.ccModel || state.model, env)
    : selectedModel;
  const effort = isCodex ? undefined : resolveEffort(model === selectedModel ? state : { ...state, ccModel: model }, cliVersion);
  // Every agent gets an explicit model that is available to it now; a Claude alias
  // never silently turns into another agent's default ([model-select](../providers/model-select.mjs)).
  // Pilot metadata (pinned model/endpoint) belongs to the topic's own agent only.
  const topicPilot = boundTopic && (boundTopic.providerId || 'claude') === providerId ? legacyTopicBinding(boundTopic) : null;
  const supervised = supervisesModel(providerId);
  let modelChoice = supervised
    ? await chooseTurnModel({ providerId, explicit: model, pinned: topicPilot?.model, env }).catch(() => null)
    : null;
  let turnModel = supervised ? (isCodex ? undefined : modelChoice?.pass) : model;
  let fallbackModel = isCodex ? modelChoice?.pass : undefined;
  const permissionMode = resolvePermMode(state, cliVersion);
  const extra = [conversationalModePrompt(state), skillInstallPrompt(skillInstall), mcpInstallPrompt(mcpInstall)];
  if (topicProjectList.length > 1) {
    extra.push(['## Проекты этой темы', 'Тема работает с несколькими проектами. Основной — рабочий каталог; остальные доступны по путям:',
      ...topicProjectList.slice(1).map(name => '- ' + name + ': ' + JSON.stringify(projectPath(name, env)))].join('\n'));
  }
  if (!autonomy) {
    const results = await takeTopicResults({ threadId: telegramTopic?.threadId ?? null, env }).catch(() => '');
    if (results) extra.push(results);
  }
  if (freshTopicSession && telegramTopic) {
    const tail = await readTopicTranscriptTail(telegramTopic.threadId, env).catch(() => '');
    if (tail) extra.push('## Недавняя переписка этой темы\nСессия начата заново (другой агент, проект или каталог). Ниже конец прежней переписки этой темы: продолжай с учётом его.\n\n' + tail);
  }
  const reminderRail = reminderOwner && !autonomy && !isAutoTurn && isLocalReminderEngine(state.engine);
  if (reminderRail) extra.push(await reminderPrompt(state, reminderOwner, env, checkSavedCodex, checkSavedCursor));
  const built = await buildSystemPromptSections({ env, workspace: baseWorkspace, cwd, timezone: state.timezone || 'UTC',
    now: contextNow, extra: extra.filter(Boolean).join('\n\n'), userText: prompt, commitPolicy: resolveCommitPolicy(state),
    projects: boundTopic ? topicProjectList : [state.activeProject].filter(Boolean) });
  // A session that keeps each prompt in its history needs the full context once;
  // a resumed turn receives only what changed ([ledger](./context-ledger.mjs)).
  const keepsContext = getProvider(providerId)?.sessionKeepsContext === true;
  const ledgerDir = botDir(env, env.HOME);
  const delivered = keepsContext && resumeId ? await ledgerEntry(ledgerDir, resumeId).catch(() => null) : null;
  const delta = delivered ? buildContextDelta({ sections: built.sections, files: built.files, previous: delivered.hashes,
    now: contextNow, timezone: state.timezone || 'UTC' }) : null;
  const contextHashes = sectionHashes(built.sections);
  const contextPrompt = delta ? delta.text : built.sections.map(section => section.text).join('\n\n');
  const requestedSkill = !isAutoTurn && !autonomy ? await portableInstructions(prompt,env) : '';
  const systemPrompt = requestedSkill ? contextPrompt + '\n\n' + requestedSkill : contextPrompt;

  if (signal?.aborted) return aborted();
  mcp=await prepareMcpLaunch(state,providerId,env,cwd);
  const installScope=mcpInstall?await nativeMcpScope(mcpInstall.provider,cwd,env):undefined;
  if (signal?.aborted) return aborted();
  if (isInterval) {
    const current = (await loadState(env)).state;
    if (signal?.aborted) return aborted();
    if (current.costPaused || intervalShouldDefer()) return { ok: false, intervalDeferred: true };
  }

  const codexProfile = isCodex ? captureCodexProfile(env) : undefined;
  let lastTool = '';
  let streamProvider = providerId, quotaWrite;
  const turnStartedAt = Date.now();
  const steering = supportsSteer(providerId) && !autonomy && !isAutoTurn && typeof onSteerReady === 'function'
    ? handle => {
      if (!handle) return onSteerReady(null);
      onSteerReady({
        threadId: handle.threadId, turnId: handle.turnId,
        get active() { return handle.active; },
        steer: text => handle.steer(text),
        async isCurrent() {
          if (signal?.aborted || !handle.active) return false;
          try {
            const current = (await loadState(env)).state;
            if (telegramTopic) {
              const row = topicRowForAddress(current, telegramTopic);
              return Boolean(row) && (topicNativeSession(row, providerId)?.sessionId || undefined) === resumeId &&
                (row.generation || 0) === topicGeneration
                && !signal?.aborted && handle.active;
            }
            return !signal?.aborted && handle.active && !sharedSessionBelongsToTopic(current) && current.engine === state.engine &&
              current.extAuthBypass === state.extAuthBypass && current.ccSessionId === state.ccSessionId &&
              (current.sessionEpoch || 0) === (state.sessionEpoch || 0) && current.activeProject === state.activeProject;
          } catch { return false; }
        },
      });
    } : undefined;
  let usageTracking = Promise.resolve();
  const pilotBinding = topicPilot;
  const launch = sessionId => runClaudeTurn({
    prompt,
    sessionId,
    // Bind this turn to the provider observed with the session, even if the
    // menu changes the selected provider before the child process starts.
    providerId,
    pinnedTopicResume: Boolean(boundTopic?.sessionId),
    topicModel: pilotBinding?.model,
    topicEndpoint: pilotBinding?.endpoint,
    codexProfile,
    mcp,
    model: turnModel,
    fallbackModel,
    effort,
    permissionMode,
    systemPrompt,
    cwd,
    signal,
    autonomy,
    onSpawn: pendingId ? onIntroPendingLaunched : undefined,
    onSteerReady: steering,
    onEvent(ev) {
      if (providerId === 'codex' && ev.type === 'system' && ev.subtype === 'codex_thread_started' && ev.provider_id === 'codex') {
        usageTracking = usageTracking.then(() => updateState(current =>
          rememberCodexUsageSession(current, ev.session_id) ? current : NO_STATE_WRITE, env)).catch(() => {});
      }
      if (ev.type === 'system' && typeof ev.provider_id === 'string') streamProvider = ev.provider_id;
      if (ev.type === 'system' && ev.subtype === 'provider') {
        onStatus?.({ kind: 'provider', providerId: ev.provider_id });
      } else if (ev.type === 'rate_limit_event' && providerId === 'claude' && streamProvider === 'claude') {
        const quota = readClaudeQuotaEvent(ev);
        if (quota) quotaWrite = saveClaudeQuota(quota, state, env, signal)
          .catch(() => console.error('[msb/agent-cc] Could not save the Claude quota snapshot'));
      } else if (ev.type === 'assistant') {
        for (const part of ev.message?.content || []) {
          if (part.type === 'tool_use' && part.name) {
            lastTool = part.name;
            onStatus?.({ kind: 'tool', name: part.name, input: summarizeInput(part.input), rawInput: part.input });
          } else if (part.type === 'text' && part.text) {
            onStatus?.({ kind: 'text', preview: part.text.slice(0, 80) });
          } else if (part.type === 'thinking') {
            onStatus?.({ kind: 'thinking' });
          }
        }
      } else if (ev.type === 'system' && ev.subtype === 'init') {
        onStatus?.({ kind: 'init', model: ev.model, sessionId: ev.session_id });
      }
    },
  });

  let result = await launch(resumeId);
  await usageTracking;
  if (result.resumeRejected && !telegramTopic) {
    const recovery = await beginClaudeResumeRecovery(state, env, signal);
    if (recovery) {
      state = recovery.state;
      firstSession = recovery.reservation;
      result = await launch(undefined);
    }
  }

  const triedModels = [];
  for (let attempt = 0; attempt < MODEL_RETRIES && modelChoice?.model && !modelChoice.pinned && result.isError &&
      !result.aborted && !signal?.aborted && isModelUnavailableError([result.text, result.stderr].filter(Boolean).join('\n')); attempt++) {
    triedModels.push(modelChoice.model);
    await markModelUnavailable(providerId, modelChoice.model, String(result.text || result.stderr || '').slice(0, 200), { env })
      .catch(() => {});
    const next = await chooseTurnModel({ providerId, explicit: model, env, exclude: triedModels }).catch(() => null);
    if (!next?.model || triedModels.includes(next.model)) break;
    modelChoice = next;
    if (isCodex) fallbackModel = next.model; else turnModel = next.model;
    console.error('[msb/agent-cc] model unavailable → retry on ' + next.model);
    result = await launch(resumeId);
    await usageTracking;
  }
  const modelNoticeText = modelChoice?.notice || '';
  if (!result.isError && !result.aborted && !signal?.aborted) {
    await recordLastTurnModel(providerId, modelChoice?.model || result.model || (supervised ? null : model), { env })
      .catch(() => {});
  }

  const codexPartial = providerId === 'codex' && result.providerId === 'codex' &&
    result.isError && result.subtype === 'error_partial' && Boolean(result.text);
  const claudeFailure = providerId === 'claude' && result.isError;
  const claudePartial = claudeFailure ? result.assistantReply : null;
  const turnWindow = codexPartial ? { start: turnStartedAt, end: Date.now() } : undefined;
  if (quotaWrite) await quotaWrite;
  let context = null;
  if (!signal?.aborted && !result.aborted) {
    context = providerId === 'claude' ? result.context ?? null
      : await readSessionContext(result.sessionId, codexProfile ?? env, { cwd, turnWindow });
  }
  const partialReply = codexPartial ? { context } : claudePartial ? { context: claudePartial.context } : null;
  result.context = partialReply ? null : context;
  if (result.sessionId && !result.resumeRejected) {
    await updateState(s=>applySessionResult(s,{snapshot:state,reservation:firstSession,result,prompt,signal,
      ...(telegramTopic ? {topic:{...telegramTopic,generation:topicGeneration,sessionId:resumeId,
        providerId:state.extAuthBypass || 'claude',project:state.activeProject,scope:topicScope,at:Date.now()}} : {}),
    }),env);
  }

  if (keepsContext && result.sessionId && !result.isError) {
    // A delta that landed in a different (new) native session left it without the
    // opening context: forget it so the next turn sends the full context.
    const ledgerWrite = delta && result.sessionId !== resumeId
      ? forgetLedger(ledgerDir, result.sessionId)
      : recordLedger(ledgerDir, result.sessionId, contextHashes);
    await ledgerWrite.catch(error => console.error('[msb/agent-cc] context ledger:', error?.code || error?.message));
  }

  if (signal?.aborted || result.aborted) {
    return { ok: false, error: 'aborted', text: 'Остановлено.', result };
  }

  const text =
    claudePartial?.text || result.text ||
    (result.isError
      ? `Ход завершился с ошибкой${result.subtype ? ` (${result.subtype})` : ''}.${result.stderr ? `\n\n${result.stderr.slice(0, 500)}` : ''}`
      : lastTool
        ? `(ход без текста; последний инструмент: ${lastTool})`
        : '(пустой ответ)');

  // Error diagnostics can contain arbitrary text. A partial error is eligible
  // only when the CLI returned actual assistant text.
  const canInstallMcp=result.text && (!result.isError || claudePartial);
  const display = result.errorDisplay;
  const shown = display ? display.before + text + display.after : text;
  return { ok: !result.isError, text: modelNoticeText ? modelNoticeText + '\n\n' + shown : shown, result, cwd, skillInstall,
    ...(modelChoice?.model ? { turnModel: modelChoice.model } : {}),
    ...(bootstrapComplete ? { bootstrapComplete: true } : {}),
    ...(display ? { modelText: text } : {}),
    ...(partialReply ? { partialReply } : {}),
    ...(claudeFailure && !claudePartial ? { terminalNotice: true } : {}),
    mcpInstall:canInstallMcp && mcpInstall?{...mcpInstall,cwd,nativeScope:installScope}:null,
    ...(reminderRail ? { reminderRail: 'cc' } : {}),
  };
  } finally {
    await mcp?.close?.();
    if (firstSession) await updateState(s => releaseFirstSession(s, firstSession) ? s : NO_STATE_WRITE, env).catch(() => {});
  }
}

function summarizeInput(input) {
  if (!input || typeof input !== 'object') return '';
  const file = input.file_path || input.path || input.command || input.pattern || '';
  return String(file).slice(0, 60);
}
