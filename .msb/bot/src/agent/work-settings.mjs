/**
 * Owner work settings that rules depend on, stored in the bot state with the other
 * settings: commit policy (owner default + per-project override) and, per project,
 * the post-turn verification. Universal wording only: no agent or model names.
 * Used by [system prompt](./system-prompt.mjs), [turn](./turn.mjs) and /settings → «🧾 Работа».
 * Checks: tests/work-settings.test.mjs.
 */
export const COMMIT_POLICIES = Object.freeze(['per-step', 'on-request', 'end-of-task']);
export const DEFAULT_COMMIT_POLICY = 'on-request';
export const COMMIT_POLICY_LABELS = Object.freeze({
  'per-step': 'После каждого шага',
  'on-request': 'Только по просьбе',
  'end-of-task': 'Один в конце задачи',
});
const LINES = Object.freeze({
  'per-step': 'Коммить после каждого значимого шага: небольшие коммиты с понятным сообщением.',
  'on-request': 'Не коммить без просьбы.',
  'end-of-task': 'Один коммит по завершении задачи.',
});

export function normalizeCommitPolicy(value) {
  return COMMIT_POLICIES.includes(value) ? value : null;
}

export function projectSettings(state = {}, project) {
  const row = project && state.projectSettings && typeof state.projectSettings === 'object' ? state.projectSettings[project] : null;
  return row && typeof row === 'object' ? row : {};
}

/** Active policy: project override → owner default → on-request. */
export function resolveCommitPolicy(state = {}, project = state.activeProject) {
  return normalizeCommitPolicy(projectSettings(state, project).commitPolicy) || normalizeCommitPolicy(state.commitPolicy) || DEFAULT_COMMIT_POLICY;
}

export function commitPolicyLine(policy) {
  return LINES[normalizeCommitPolicy(policy) || DEFAULT_COMMIT_POLICY];
}

/** Mutates a state copy: owner default (project omitted) or a project override (null = inherit). */
export function applyCommitPolicy(state, policy, project) {
  const value = normalizeCommitPolicy(policy);
  if (!project) {
    if (value) state.commitPolicy = value; else delete state.commitPolicy;
    return state;
  }
  const all = state.projectSettings && typeof state.projectSettings === 'object' ? { ...state.projectSettings } : {};
  const row = { ...(all[project] || {}) };
  if (value) row.commitPolicy = value; else delete row.commitPolicy;
  if (Object.keys(row).length) all[project] = row; else delete all[project];
  state.projectSettings = all;
  return state;
}
