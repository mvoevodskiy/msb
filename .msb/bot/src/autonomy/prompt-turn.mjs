/**
 * Execute a stateless saved prompt in the old autonomy workspace. [Policy](./prompt-policy.mjs)
 * supplies the tools for [Claude](../agent/claude.mjs), the registered Codex adapter,
 * or the Cursor adapter. [Freshness](./prompt-freshness.mjs) refuses before spawn.
 * Quiet outcomes use [trimQuietOwnerText](#trimQuietOwnerText) before
 * [delivery](./prompt-delivery.mjs). [Saved roles](./prompt-team.mjs) use the same
 * tool boundary and claimed action. [Dispatcher](./reminder-dispatch.mjs) owns
 * cancellation, delivery and history.
 * Saved cost pause is checked before launch; [tests](../../tests/saved-codex-prompt-action.test.mjs)
 * and [contract](../../tests/reference/parity-owner-spend-contract.txt) describe its limits.
 * Checks: [saved-prompt-action](../../tests/saved-prompt-action.test.mjs),
 * [quiet-owner-trim](../../tests/quiet-owner-trim.test.mjs).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { runOpenaiTurn } from '../providers/adapters/openai.mjs';
import { openaiCompatConfigured } from '../providers/openai-compat.mjs';
import { runClaudeTurn } from '../agent/claude.mjs';
import { actionRoot, botRoot, homeDir, msbRoot, sessionDir } from '../paths.mjs';
import { loadState } from '../state.mjs';
import { savedPromptPlan } from './prompt-policy.mjs';
import { checkSavedPromptFreshness } from './prompt-freshness.mjs';
import { savedClaudeHelperRoles, savedClaudeHelpersSupported, savedClaudeTeamRoster } from './saved-claude-helpers.mjs';
import { promptTeamInstructions, savedPromptTeam } from './prompt-team.mjs';
import { physicalRecordPath } from './record-file.mjs';

const quietMarker = '[NOTHING_TO_REPORT]';
const stopped = { status: 'stopped', detail: 'ход прерван остановкой фоновых задач' };
const deferred = { status: 'deferred', detail: 'изолированный запуск сейчас недоступен' };

async function protectedPaths(env, provider) {
  const home = homeDir(env);
  const runtime = msbRoot(env);
  const bot = botRoot(env);
  const action = actionRoot(env);
  const paths = [path.join(home, '.ssh', '**'), path.join(home, '.scripter', '**'),
    path.join(home, '.claude', '**'), path.join(home, '.claude.json'), path.join(home, '.codex', '**'),
    path.join(home, '.cursor', '**'),
    path.join(runtime, '.env'), path.join(runtime, 'state.json'), path.join(runtime, 'sessions', '**'),
    path.join(runtime, 'bots', '**', '.env'), path.join(runtime, 'bots', '**', 'state.json'),
    path.join(runtime, 'bots', '**', 'ext-providers.json'), path.join(runtime, 'bots', '**', 'sessions', '**'),
    path.join(bot, '.env'), path.join(bot, 'state.json'), path.join(bot, 'ext-providers.json'),
    path.join(sessionDir(env), '**'), path.join(action, 'actions.json'), path.join(action, 'autonomy', '*.json*')];
  if (provider === 'codex' || provider === 'cursor') {
    paths.push(path.join(runtime, 'bots', '**', 'actions.json'),
      path.join(action, '.records-*', '**'), path.join(action, 'autonomy', '.records-*', '**'));
  }
  if (env.CLAUDE_CONFIG_DIR) paths.push(path.join(env.CLAUDE_CONFIG_DIR, '**'));
  if (env.CODEX_HOME) paths.push(path.join(env.CODEX_HOME, '**'));
  const physical = await Promise.all(paths.map(value => physicalRecordPath(path.resolve(value)).catch(() => path.resolve(value))));
  return [...new Set([...paths.map(value => path.resolve(value)), ...physical])];
}

function workspaceName(provider) {
  return provider === 'cursor' ? 'cursor-workspace' : 'cc-workspace';
}

function taskInstructions(action, { quiet, provider, tools, handoff, shell }, teamPrompt) {
  const fields = ['canWithoutApproval', 'needsApproval', 'escalateWhen', 'whatNotToDo'];
  const saved = action.authority ?? {};
  const lines = ['Твои полномочия на этом ходу (владелец записал их заранее, спросить его сейчас нельзя).',
    'Работай в рамках доступных инструментов. Результат получит владелец задачи в Telegram.'];
  if ((provider === 'codex' || provider === 'cursor') && tools.includes('Agent')) {
    lines.push('В этом задании можно привлекать помощников. Передавай им часть задания в рамках тех же полномочий.');
  }
  if (provider === 'cursor' && handoff) {
    const next = typeof action.handoff?.next === 'string' ? action.handoff.next.trim() : '';
    lines.push('Handoff: делегируй куски работы внутри этого хода (подзадачи/агенты Cursor), без публикации наружу.'
      + (next ? ' Дальше по плану: ' + next.slice(0, 350) : ''));
  }
  if (provider === 'cursor' && shell) {
    lines.push('Разрешены shell-команды в рамках задания (inspect/scan). Не трогай секреты и чужие аккаунты.');
  }
  const labels = ['Разрешено без согласования', 'Требует согласования', 'Когда сообщить владельцу', 'Запрещено'];
  for (const [index, field] of fields.entries()) {
    const entries = Array.isArray(saved[field]) ? saved[field].filter(value => typeof value === 'string') : [];
    if (entries.length) lines.push(labels[index] + ' — ' + entries.join(', ').slice(0, 350));
  }
  lines.push('', action.task.prompt);
  if (quiet) {
    lines.push('',
      'Итоговый ответ — только одно из трёх, с первой строки: ровно ' + quietMarker
      + '; или отчёт со строки «🟢 От тебя ничего не нужно»; или «🔴 Нужно от тебя: …». '
      + 'Любой текст до маркеров уйдёт в чат или будет отрезан ядром — писать так нельзя.');
  }
  if (teamPrompt) lines.push('', teamPrompt);
  if ((provider === 'claude' || provider === 'cursor') && action.task.helpers === false) {
    lines.push('', 'Помощников не зови, всю работу делай сам: так попросил владелец.');
  }
  return lines.join('\n');
}

function quietText(value) {
  return value.replace(/```[a-z]*\n?/gi, '').replace(/[`*>#«»"']/g, '').trim().replace(/[.!;]+$/, '').trim().toUpperCase();
}

function quietFencesBalanced(lines) {
  return lines.filter(line => /^\s*```/.test(line)).length % 2 === 0;
}

/** True when the model answer is the quiet silence marker, including a glued trailing one. */
export function quietResult(value) {
  const text = String(value ?? '').trimEnd();
  if (!text || quietText(text) === quietMarker) return true;
  const lines = text.split('\n');
  const last = lines.pop();
  if (!quietFencesBalanced(lines)) return false;
  if (quietText(last) === quietMarker) return true;
  return /\[NOTHING_TO_REPORT\]\s*$/i.test(text);
}

/**
 * Drop quiet-task thinking before the owner report markers.
 * First match wins; «Нашёл N поводов…» also gets the green header.
 */
export function trimQuietOwnerText(text) {
  const src = String(text ?? '');
  const candidates = [
    { re: /^🟢\s*От тебя ничего не нужно\s*$/m, wrap: false },
    { re: /^🔴\s*Нужно от тебя:.*/m, wrap: false },
    { re: /^Нашёл\s+\d+\s+поводов для публикации/m, wrap: true },
  ];
  let best = null;
  for (const candidate of candidates) {
    const match = candidate.re.exec(src);
    if (match && (best == null || match.index < best.index)) {
      best = { index: match.index, wrap: candidate.wrap };
    }
  }
  if (!best) return src.trimEnd();
  const tail = src.slice(best.index).trimEnd();
  return best.wrap ? ('🟢 От тебя ничего не нужно\n' + tail) : tail;
}

function providerLabel(provider) {
  if (provider === 'openai') return 'OpenAI-compatible';
  if (provider === 'codex') return 'Codex';
  if (provider === 'cursor') return 'Cursor';
  return 'Claude';
}

// No provider ran on these error paths. Preserve a due occurrence if the
// spend state changed or could not be read while that error was prepared.
async function earlyPromptError(result, signal, env) {
  if (signal.aborted) return stopped;
  try {
    const { state } = await loadState(env);
    if (!state.costPaused) return result;
  } catch { /* fail closed and retry the unstarted occurrence */ }
  return { ...deferred, costPauseDeferred: true };
}

function usageMetrics(result, plan, interrupted = false) {
  const usage = result?.usage;
  const parentInput = usage ? usage.inputTokens + usage.cacheReadTokens + usage.cacheCreationTokens : undefined;
  // Old JO charged the whole observed helper total to the daily input budget.
  const knownInputs = [parentInput, result?.helperTokens].filter(Number.isFinite);
  return { meteredUsd: result?.meteredCostUsd, fileCommitStarted: result?.fileCommitStarted,
    tokensIn: knownInputs.length ? knownInputs.reduce((total, part) => total + part, 0) : undefined,
    tokensOut: usage?.outputTokens, usageIncomplete: result?.usageIncomplete || interrupted || undefined,
    ...(plan.provider === 'codex' && result?.providerId === 'codex' ? { providerId: 'codex',
      usageCachedTokens: Number.isSafeInteger(result.usageCachedTokens) && result.usageCachedTokens >= 0
        ? result.usageCachedTokens : undefined } : {}) };
}

export async function runSavedPrompt(action, plan, { signal, isCurrent, runCodexPrompt, runCursorPrompt }, env = process.env) {
  if (signal.aborted) return stopped;
  if (plan.modelError) {
    return earlyPromptError({ status: 'error', error: plan.modelError, text: plan.modelError }, signal, env);
  }
  const freshness = await checkSavedPromptFreshness(action, { env });
  if (!freshness.ok) {
    const message = 'источник протух: ' + freshness.path;
    return earlyPromptError({ status: 'error', error: message, text: message, stale: true }, signal, env);
  }

  const root = actionRoot(env);
  const name = workspaceName(plan.provider);
  const expected = path.join(await fs.realpath(root), 'autonomy', name);
  const logical = path.join(root, 'autonomy', name);
  if (await physicalRecordPath(logical) !== expected) return deferred;
  await fs.mkdir(logical, { recursive: true, mode: 0o700 });
  const cwd = await fs.realpath(logical);
  if (cwd !== expected) return deferred;
  const [denied, claudeHelpersSupported] = await Promise.all([
    protectedPaths(env, plan.provider),
    plan.provider === 'claude' && plan.tools.includes('Agent') && savedClaudeHelpersSupported(env),
  ]);
  const directories = [homeDir(env), os.tmpdir()];
  let costPauseDeferred = false;
  const canLaunch = async () => {
    if (turnSignal.aborted || await fs.realpath(logical) !== cwd || !await isCurrent()) return false;
    let state;
    try { ({ state } = await loadState(env)); }
    catch { costPauseDeferred = true; return false; }
    if (state.costPaused) costPauseDeferred = true;
    return !signal.aborted && !state.costPaused && isDeepStrictEqual(
      savedPromptPlan(action, state, env, Boolean(runCodexPrompt), Boolean(runCursorPrompt)),
      plan,
    );
  };

  const timeout = AbortSignal.timeout(plan.timeoutMs);
  const turnSignal = AbortSignal.any([signal, timeout]);
  const team = savedPromptTeam(action);
  const roster = claudeHelpersSupported && team.length ? savedClaudeTeamRoster(team) : undefined;
  const teamPrompt = promptTeamInstructions(team, plan.provider, roster && [...roster.keys()]);
  const prompt = taskInstructions(action, plan, teamPrompt);
  let result, attemptedCodex = false;
  try {
    if (plan.provider === 'openai') {
      if (!await openaiCompatConfigured(env,env.HOME)) return deferred;
      const api = await runOpenaiTurn({prompt,env,home:env.HOME,isolated:true,signal:turnSignal,canLaunch});
      if (api) result = {providerId:plan.provider,isError:!api.ok,text:api.ok ? api.text : '',
        usageIncomplete:!api.usage, usage:api.usage && {inputTokens:api.usage.input_tokens,
          outputTokens:api.usage.output_tokens,cacheReadTokens:0,cacheCreationTokens:0}};
    } else if (plan.provider === 'codex') {
      attemptedCodex = typeof runCodexPrompt === 'function';
      result = await runCodexPrompt?.({ prompt, cwd, model: plan.model, tools: plan.tools,
        directories, denied, signal: turnSignal, canLaunch }, env);
    } else if (plan.provider === 'cursor') {
      result = await runCursorPrompt?.({
        prompt, cwd, model: plan.model, continuous: plan.continuous, handoff: plan.handoff,
        shell: plan.shell, actionId: action.id, signal: turnSignal, canLaunch, timeoutMs: plan.timeoutMs,
      }, env);
    } else if (await canLaunch()) {
      const disallowedTools = ['mcp__*', 'Bash', 'Monitor', 'Skill', 'Workflow',
        ...denied.flatMap(value => ['Read', 'Edit'].map(tool => tool + '(/' + value + ')'))];
      const agents = roster ? Object.fromEntries(roster) : savedClaudeHelperRoles;
      result = await runClaudeTurn({ prompt, cwd, providerId: 'claude',
        permissionMode: 'acceptEdits', model: plan.model, autonomy: true, allowedTools: plan.tools,
        disallowedTools, isolated: { tools: plan.tools, directories,
          ...(claudeHelpersSupported ? { agents } : {}) }, signal: turnSignal });
    }
  } catch {
    const unknown = attemptedCodex ? { providerId: 'codex', usageIncomplete: true } : {};
    if (signal.aborted) return costPauseDeferred ? { ...stopped, ...unknown, costPauseDeferred: true } : { ...stopped, ...unknown };
    if (costPauseDeferred) return { ...deferred, costPauseDeferred: true };
    return { ...unknown, status: 'error', error: 'не удалось запустить ' + providerLabel(plan.provider) + ' для фоновой задачи' };
  }
  if (signal.aborted) {
    const known = plan.provider === 'codex' && result?.providerId === 'codex' ? usageMetrics(result, plan, true)
      : attemptedCodex && !result ? { providerId: 'codex', usageIncomplete: true } : {};
    return result?.fileCommitStarted ? { ...stopped, ...known, fileCommitStarted: true }
      : costPauseDeferred ? { ...stopped, ...known, costPauseDeferred: true } : { ...stopped, ...known };
  }
  if (timeout.aborted && !result) return costPauseDeferred ? { ...deferred, costPauseDeferred: true }
    : { ...(attemptedCodex ? { providerId: 'codex', usageIncomplete: true } : {}),
      status: 'error', error: 'ход прерван по сроку', timeout: true };
  if (!result) return costPauseDeferred ? { ...deferred, costPauseDeferred: true } : deferred;
  const metrics = usageMetrics(result, plan, timeout.aborted && plan.provider === 'codex');
  if (timeout.aborted) return { ...metrics, status: 'error', error: 'ход прерван по сроку', timeout: true, text: result.text };
  if (result.isError || (result.providerId && result.providerId !== plan.provider)) {
    return { ...metrics, status: 'error', error: 'ход движка не удался', text: result.assistantTextObserved ? result.text : '' };
  }
  if (plan.quiet) {
    if (quietResult(result.text)) {
      return { ...metrics, status: 'skipped', detail: 'нечего сообщить — задача промолчала штатно (маркер тишины)' };
    }
    const trimmed = trimQuietOwnerText(result.text);
    if (!trimmed.trim() || quietResult(trimmed)) {
      return { ...metrics, status: 'skipped', detail: 'нечего сообщить — задача промолчала штатно (маркер тишины)' };
    }
    return { ...metrics, status: 'ok', text: trimmed, quietOwner: true, detail: 'доставлено' };
  }
  return { ...metrics, status: 'ok', text: result.text, detail: 'доставлено' };
}
