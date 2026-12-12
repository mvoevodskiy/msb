/**
 * Входящий перенос контекста в бота, который откроет тему.
 * Исходный журнал не переписывается. Пакет ждёт в inbox, пока бот не на связи.
 * Кладёт текст [topic handoff](../telegram/topic-native.mjs) и следующий ход.
 * Проверки: [digest-board](../../tests/digest-board.test.mjs),
 * [повтор доставки](../../tests/digest-handoff-retry.test.mjs),
 * [контекст следующего хода](../../tests/digest-handoff-queue.test.mjs).
 */
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { withFileLock } from '../../shared/file-lock.mjs';
import { botRoot } from '../paths.mjs';
import { packageText } from './policy.mjs';

export function inboxDir(env = process.env) {
  return path.join(botRoot(env), 'digest', 'inbox');
}

function threadFile(threadId, env) {
  return path.resolve(botRoot(env), 'digest', 'thread', `${threadId}.txt`);
}

function arrivalFile(env) {
  return path.resolve(botRoot(env), 'digest', 'arrival.txt');
}

export async function enqueueHandoff(destBotId, item, env = process.env) {
  const dest = { ...env, MSB_BOT_ID: destBotId };
  const dir = inboxDir(dest);
  await fs.mkdir(dir, { recursive: true });
  const pkg = {
    deliveryId: randomUUID(),
    id: item.id,
    kind: item.kind,
    claim: item.claim,
    why: item.why,
    sourceBot: item.sourceBot,
    sourceTopic: item.sourceTopic || '',
    sourceThreadId: item.sourceThreadId || null,
    excerpt: item.excerpt || '',
    ownerText: item.ownerText || '',
    destThreadId: item.destThreadId || null,
    create: item.create === true,
  };
  await saveRequest(path.join(dir, `${pkg.deliveryId}.json`), pkg);
  return pkg;
}

async function saveRequest(file, pkg) {
  await replaceFile(file, JSON.stringify(pkg) + '\n');
}

async function replaceFile(file, text) {
  const temp = file + '.tmp';
  await fs.writeFile(temp, text, { mode: 0o600 });
  await fs.rename(temp, file);
}

export async function applyInbox(env, deps) {
  const dir = inboxDir(env);
  let names = [];
  try { names = (await fs.readdir(dir)).filter(name => name.endsWith('.json')); }
  catch (error) { if (error?.code === 'ENOENT') return []; throw error; }
  const done = [];
  for (const name of names) {
    const id = await applyQueuedHandoff(name, deps, env);
    if (id) done.push(id);
  }
  return done;
}

/** Both a local click and the scheduler can pick up this inbox entry. */
export function applyQueuedHandoff(name, deps, env = process.env) {
  const dir = inboxDir(env);
  const file = path.join(dir, name);
  return withFileLock(path.join(dir, '.dispatch'), async () => {
    let pkg;
    try { pkg = JSON.parse(await fs.readFile(file, 'utf8')); }
    catch (error) { if (error?.code === 'ENOENT') return null; throw error; }
    const applied = await deliverPackage(pkg, {
      ...deps, saveNotice: threadId => saveRequest(file, { ...pkg, notice: { threadId } }),
    });
    if (!applied) return false;
    await fs.unlink(file);
    return pkg.id;
  });
}

export async function deliverPackage(pkg, deps) {
  const text = packageText(pkg);
  let threadId = pkg.notice?.threadId;
  if (threadId === undefined) {
    threadId = pkg.destThreadId || null;
    if (threadId) {
      await deps.writeExisting(threadId, text);
    } else if (pkg.create && deps.createTopic) {
      threadId = await deps.createTopic(clip(pkg.claim, 60), text);
      if (!threadId) return false;
    } else if (deps.writeArrival) {
      await deps.writeArrival(text);
    } else {
      return false;
    }
    await deps.saveNotice?.(threadId);
  }
  await deps.send(threadId, text);
  return true;
}

// A legacy file is one plain-text package. Multiple pending packages retain their boundaries.
const QUEUE_HEADER = 'MSB-DIGEST-PREFIX/1\n';

async function readQueue(file) {
  try {
    const raw = await fs.readFile(file, 'utf8');
    if (raw.startsWith(QUEUE_HEADER)) return JSON.parse(raw.slice(QUEUE_HEADER.length));
    return [raw.trim()].filter(Boolean);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

async function addPrefix(file, text) {
  const context = String(text || '').trim();
  if (!context) return;
  await withFileLock(file, async () => {
    const queue = await readQueue(file) || [];
    if (queue.includes(context)) return;
    queue.push(context);
    const content = queue.length === 1 && !context.startsWith(QUEUE_HEADER)
      ? context : QUEUE_HEADER + JSON.stringify(queue);
    await replaceFile(file, content + '\n');
  });
}

export function writeThreadContext(threadId, text, env = process.env) {
  return addPrefix(threadFile(threadId, env), text);
}

export function writeArrival(text, env = process.env) {
  return addPrefix(arrivalFile(env), text);
}

export async function takeThreadPrefix(threadId, env = process.env) {
  if (!Number.isInteger(threadId) || threadId <= 1) return '';
  return takeFile(threadFile(threadId, env));
}

export async function takeArrivalPrefix(env = process.env) {
  return takeFile(arrivalFile(env));
}

async function takeFile(file) {
  // Most turns have no handoff. Avoid creating a lock for every such topic.
  try { await fs.access(file); }
  catch (error) {
    if (error?.code === 'ENOENT') return '';
    throw error;
  }
  return withFileLock(file, async () => {
    const queue = await readQueue(file);
    if (!queue) return '';
    const prefix = queue.join('\n\n');
    await fs.unlink(file);
    return prefix;
  });
}

function clip(text, max) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}
