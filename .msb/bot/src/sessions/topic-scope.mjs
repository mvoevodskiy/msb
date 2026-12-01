/**
 * Validate a topic resume before the [turn](../agent/turn.mjs) or
 * [compact](../telegram/bot.mjs) calls its provider. The [registry](./topic.mjs)
 * owns IDs. Legacy paths describe the physical scope used by the pilot.
 * [Checks](../../tests/topic-sessions.test.mjs).
 */
import fs from 'node:fs/promises';
import { resolveCodexProfileDir } from '../../shared/codex-profile.mjs';
import { isProviderSession } from '../../shared/session-starts.mjs';
import { botRoot } from '../paths.mjs';
import { legacyTopicBinding } from './topic.mjs';

export const TOPIC_RESUME_ERROR = 'Сессия этой темы сейчас недоступна. Проверь подключение и рабочий проект.';

export async function canResumeTopic(state, row, threadId, cwd, env = process.env) {
  const id = row.sessionId;
  if (!id) return true;
  const providerId = state.extAuthBypass || 'claude';
  if (!isProviderSession(id, providerId)) return false;
  if (Object.entries(state.privateTopics?.topics || {}).some(([key, other]) =>
    key !== String(threadId) && other?.sessionId === id)) return false;
  const legacy = legacyTopicBinding(row);
  if (!legacy?.cwd && !legacy?.profileDir) return true;
  try {
    if (legacy.cwd && await fs.realpath(cwd) !== legacy.cwd) return false;
    if (!legacy.profileDir) return true;
    const profile = providerId === 'codex' ? resolveCodexProfileDir(cwd, env) : botRoot(env);
    return await fs.realpath(profile) === legacy.profileDir;
  } catch {
    return false;
  }
}
