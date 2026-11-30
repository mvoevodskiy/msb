/**
 * On-disk native session and the text kept for a topic whose native session is gone.
 * The registry itself stays in [topic](../sessions/topic.mjs); this file does not
 * write state.json. [Menu](./topic-menu.mjs) asks before creating a topic.
 * [Checks](../../tests/topic-sessions.test.mjs).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { homeDir, botRoot } from '../paths.mjs';

const TAIL = 12_000;

export function transcriptPath(threadId, env = process.env) {
  return path.join(botRoot(env), 'topic-transcripts', `${threadId}.txt`);
}

export async function nativeSessionPresent(sessionId, provider, env = process.env) {
  if (!sessionId || !provider) return false;
  try {
    if (provider === 'codex') {
      const native = /^ext:codex:(.+)$/.exec(sessionId)?.[1];
      if (!native) return false;
      const root = path.resolve(env.CODEX_HOME || path.join(homeDir(env), '.codex'), 'sessions');
      const files = await fs.readdir(root, { recursive: true });
      return files.filter(name => String(name).endsWith(`-${native}.jsonl`)).length === 1;
    }
    if (provider === 'claude') {
      const root = path.join(homeDir(env), '.claude', 'projects');
      const files = await fs.readdir(root, { recursive: true });
      return files.some(name => String(name).endsWith(`${sessionId}.jsonl`));
    }
    // Cursor, Grok and Qwen keep their own stores. A missing checker must not
    // drop a live session; resume is attempted and the provider reports a miss.
    return true;
  } catch (error) {
    return error?.code !== 'ENOENT';
  }
}

export async function appendTopicTranscript(threadId, userText, assistantText, env = process.env) {
  const file = transcriptPath(threadId, env);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const block = `\n\n--- пользователь\n${String(userText || '').trim()}\n\n--- бот\n${String(assistantText || '').trim()}\n`;
  await fs.appendFile(file, block);
}

/** Copy saved text into a new topic. The source file and native session stay untouched. */
export async function writeTopicHandoff(threadId, text, env = process.env) {
  const file = transcriptPath(threadId, env);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, String(text || '').trim() + '\n');
}

export async function readTopicTranscriptTail(threadId, env = process.env) {
  try {
    const text = await fs.readFile(transcriptPath(threadId, env), 'utf8');
    const trimmed = text.trim();
    if (!trimmed) return '';
    return trimmed.length <= TAIL ? trimmed : trimmed.slice(-TAIL);
  } catch (error) {
    if (error?.code === 'ENOENT') return '';
    throw error;
  }
}
