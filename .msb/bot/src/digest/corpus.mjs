/**
 * Тексты тем всех ботов владельца и общий список задач.
 * Находки считает [signals](./signals.mjs). Доска основного бота сюда не входит.
 * Проверки: [digest-board](../../tests/digest-board.test.mjs).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { autonomyDir, botRoot, msbRoot } from '../paths.mjs';
import { DIGEST_TOPIC_NAME } from './policy.mjs';

const TAIL = 6_000;
const TOPICS = 20;

export async function listBotIds(env = process.env) {
  const root = path.join(msbRoot(env), 'bots');
  try {
    const entries = await fs.readdir(root, { withFileTypes: true });
    return entries.filter(entry => entry.isDirectory() && /^[a-zA-Z0-9_-]{1,32}$/.test(entry.name))
      .map(entry => entry.name).sort();
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
}

export async function readCorpus(env = process.env) {
  const ids = await listBotIds(env);
  const bots = [];
  for (const id of ids) {
    const botEnv = { ...env, MSB_BOT_ID: id };
    const root = botRoot(botEnv);
    let state = {};
    try { state = JSON.parse(await fs.readFile(path.join(root, 'state.json'), 'utf8')); }
    catch (error) { if (error?.code !== 'ENOENT') throw error; }
    const topics = state.privateTopics?.topics || {};
    const dir = path.join(root, 'topic-transcripts');
    let names = [];
    try { names = (await fs.readdir(dir)).filter(name => /^\d+\.txt$/.test(name)).slice(0, TOPICS); }
    catch (error) { if (error?.code !== 'ENOENT') throw error; }
    const rows = [];
    for (const name of names) {
      const threadId = Number(name.slice(0, -4));
      const row = topics[threadId] || topics[String(threadId)] || {};
      const file = path.join(dir, name);
      const stat = await fs.stat(file);
      const raw = await fs.readFile(file, 'utf8');
      rows.push({
        threadId,
        name: row.name || '',
        digest: row.digest === true || row.name === DIGEST_TOPIC_NAME,
        mtimeMs: stat.mtimeMs,
        tail: raw.length > TAIL ? raw.slice(-TAIL) : raw,
      });
    }
    bots.push({ id, topics: rows });
  }
  return { bots, tasks: await readTasks(env), runs: await readRuns(env) };
}

async function readTasks(env) {
  try {
    const data = JSON.parse(await fs.readFile(path.join(autonomyDir(env), 'tasks.json'), 'utf8'));
    return Array.isArray(data.tasks) ? data.tasks : [];
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
}

async function readRuns(env) {
  try {
    const raw = await fs.readFile(path.join(autonomyDir(env), 'runs.jsonl'), 'utf8');
    const runs = [];
    for (const line of raw.split('\n').slice(-500)) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        if (entry && typeof entry.taskId === 'string' && typeof entry.ok === 'boolean' && typeof entry.at === 'string') {
          runs.push({ taskId: entry.taskId, ok: entry.ok, at: entry.at });
        }
      } catch { /* битая строка журнала не ломает разбор */ }
    }
    return runs;
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
}
