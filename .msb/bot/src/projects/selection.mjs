/**
 * Explicit project/default choice → one core state transaction. Native files stay.
 * Without dialogue topics the choice is the bot's activeProject.
 * With topics it is the current topic row: General does not switch the bot,
 * and another topic keeps its own project and session.
 * [Routes/forms](../telegram/routes/projects.mjs) validate via [paths](./paths.mjs).
 * Existing first-turn placement is [shared](../../shared/session-starts.mjs): cancel
 * all old workspace reservations so a late provider cannot park its ID again.
 * Topic reset clears only that row ([registry](../sessions/topic.mjs)).
 * [Contract](../../tests/reference/parity-projects-contract.txt), [checks](../../tests/projects.test.mjs),
 * [topic choice](../../tests/topic-projects.test.mjs).
 */
import {updateState, NO_STATE_WRITE} from '../state.mjs';
import {clearTopicSession, openTopicRows, topicRow, topicsActive} from '../sessions/topic.mjs';
import {resolveProjectDirectory} from './paths.mjs';

export function projectSelectionScope(state, threadId) {
  if (!topicsActive(state) || !openTopicRows(state?.privateTopics).length) return {kind:'global'};
  if (!Number.isSafeInteger(threadId) || threadId <= 1) return {kind:'general'};
  if (!topicRow(state, threadId)) return {kind:'unbound'};
  return {kind:'topic', threadId};
}

/** The project a topic list should mark. Missing row project means workspace. */
export function topicProjectName(state, threadId) {
  const project = topicRow(state, threadId)?.project;
  return project || undefined;
}

export async function selectProject(name, env = process.env) {
  if (name !== undefined) await resolveProjectDirectory(name, env);
  return updateState(state => applyProjectSelection(state,name), env);
}

export function applyTopicProjectSelection(state, threadId, name) {
  const row = topicRow(state, threadId);
  if (!row || !Number.isSafeInteger(threadId) || threadId <= 1) return false;
  row.project = name ?? null;
  clearTopicSession(state, threadId);
  return true;
}

/** Validated topic choice. Null means the topic row disappeared before the write. */
export async function selectTopicProject(threadId, name, env = process.env) {
  if (name !== undefined) await resolveProjectDirectory(name, env);
  let applied = false;
  const state = await updateState(current => {
    applied = applyTopicProjectSelection(current, threadId, name);
    return applied ? current : NO_STATE_WRITE;
  }, env);
  return applied ? state : null;
}

export function applyProjectSelection(state,name) {
  if (name === undefined) delete state.activeProject;
  else state.activeProject = name;
  delete state.ccSessionId;
  delete state.lastCcUsage;
  delete state.parkedCcSessions;
  delete state.pendingCcSessionStarts;
  delete state.projectTaskMode;
  delete state.projectTaskModeOnce;
  state.sessionEpoch = (Number.isSafeInteger(state.sessionEpoch) ? state.sessionEpoch : 0) + 1;
  return state;
}
