/**
 * Saved prompt authority from old B9/JO. [Dispatcher](./reminder-dispatch.mjs)
 * checks a captured plan before claim; [native runner](./prompt-turn.mjs) uses
 * the same plan again before spawn. [Registration](./prompt-registration.mjs) uses
 * the same ordinary-action boundary. Cursor widens admission for legacy
 * freshness/shell/continuous/handoff without opening those on Claude-isolated.
 * [Checks](../../tests/saved-prompt-action.test.mjs),
 * [Cursor checks](../../tests/saved-cursor-prompt.test.mjs).
 */
import { resolveSavedClaudeOAuth } from '../../shared/provider-env-inherit.mjs';
import { resolveModel } from '../state.mjs';
import { isLocalReminderEngine } from './reminder-policy.mjs';

const baseTools = ['Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'TodoWrite', 'ToolSearch'];
const editTools = ['Write', 'Edit', 'NotebookEdit'];
export function savedPromptProvider(state, env = process.env, codexAvailable = false, cursorAvailable = false) {
  if (!isLocalReminderEngine(state.engine)) return;
  const subscription = state.authMode === 'subscription' && state.hasSubscriptionAuth;
  const provider = state.extAuthBypass || 'claude';
  if (provider === 'openai' && env.JARVIS_CC_ONLY !== '1') return provider;
  if (provider === 'cursor' && cursorAvailable && env.JARVIS_CC_ONLY !== '1') return provider;
  if (provider === 'codex' && codexAvailable && subscription && env.JARVIS_CC_ONLY !== '1') return provider;
  const oauth = (!state.authMode || state.authMode === 'subscription')
    && resolveSavedClaudeOAuth(env);
  if (provider === 'claude' && (subscription || oauth)) return provider;
}

/** Narrow Claude/Codex admission — no freshness, shell, continuous, or handoff. */
export function ordinarySavedPrompt(action) {
  const { task, authority, capability, output } = action;
  return task?.kind === 'prompt' && ['narrow', 'standard'].includes(authority?.profile ?? 'narrow') &&
    ['none', 'read'].includes(capability ?? 'read') && !task.shell && !task.bashAllow?.length &&
    !action.requiresApproval && action.run?.memory !== 'continuous' && action.memory !== 'continuous' &&
    !action.handoff && !task.sources?.length && !task.freshness && !action.verify?.enabled &&
    !output?.store && (!output?.format || output.format === 'tg-message');
}

/**
 * Legacy Cursor admission for live actions.json rows that ordinary rejects.
 * Still excludes verify/sources/act+approval (P2).
 */
export function legacyCursorSavedPrompt(action) {
  const { task, authority, capability, output } = action;
  if (task?.kind !== 'prompt') return false;
  if (action.requiresApproval) return false;
  if (task.sources?.length || action.verify?.enabled) return false;
  if (output?.store) return false;
  if (output?.format && output.format !== 'tg-message') return false;
  const profile = authority?.profile ?? 'narrow';
  const cap = capability ?? 'read';
  if (!['narrow', 'standard', 'inspect'].includes(profile)) return false;
  if (!['none', 'read', 'scan'].includes(cap)) return false;
  if ((task.shell || task.bashAllow?.length) && !(profile === 'inspect' && cap === 'scan')) return false;
  return true;
}

function planTimeoutMs(action, { cursor = false } = {}) {
  const declared = action.budget?.maxRunSeconds;
  const fallback = cursor ? 1200 : 1800;
  const ceiling = cursor ? 3600 : 1800;
  const seconds = Number.isFinite(declared)
    ? Math.min(ceiling, Math.max(30, Math.round(declared)))
    : fallback;
  return seconds * 1000 - 15_000;
}

export function savedPromptPlan(action, state, env = process.env, codexAvailable = false, cursorAvailable = false) {
  const provider = savedPromptProvider(state, env, codexAvailable, cursorAvailable);
  if (!provider) return;
  const admitted = provider === 'cursor' ? legacyCursorSavedPrompt(action) : ordinarySavedPrompt(action);
  if (!admitted) return;
  const { task, authority, capability, output } = action;
  // Older API jobs stored their no-tools contract as a provider pin.
  // Cursor's unattended CLI cannot enforce that contract.
  const textOnly = task.textOnly === true || task.provider === 'openai';
  const model = provider === 'claude' ? resolveModel(state) : undefined;
  if (textOnly || provider === 'openai') {
    if (provider === 'cursor' || task.helpers || task.team?.length) return;
    if (!textOnly && capability !== 'none') return;
    return { provider, model, tools: [], timeoutMs: planTimeoutMs(action),
      quiet: output?.emptyIsValidOutcome === true };
  }
  // Codex and Cursor read their current per-bot model in the isolated adapter.
  const tools = [...baseTools];
  if (authority?.profile === 'standard' || authority?.profile === 'inspect' || (capability ?? 'read') === 'read' || capability === 'scan') {
    tools.push(...editTools);
  }
  if (provider === 'cursor' && (task.shell || task.bashAllow?.length)) tools.push('Bash');
  if (task.helpers !== false) tools.push('Agent', 'Task');
  const continuous = action.run?.memory === 'continuous' || action.memory === 'continuous';
  const handoff = Boolean(action.handoff);
  const shell = Boolean(task.shell || task.bashAllow?.length);
  const quiet = output?.emptyIsValidOutcome === true;
  return {
    provider,
    model,
    tools,
    timeoutMs: planTimeoutMs(action, { cursor: provider === 'cursor' }),
    quiet,
    continuous: continuous || undefined,
    handoff: handoff || undefined,
    shell: shell || undefined,
  };
}
