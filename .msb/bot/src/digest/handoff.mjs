/**
 * Входящий перенос контекста в бота, который откроет тему.
 * Исходный журнал не переписывается. Пакет ждёт в inbox, пока бот не на связи.
 * Кладёт текст [topic handoff](../telegram/topic-native.mjs) и следующий ход.
 * Проверки: [digest-board](../../tests/digest-board.test.mjs),
 * [повтор доставки](../../tests/digest-handoff-retry.test.mjs).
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
  return path.join(botRoot(env), 'digest', 'thread', `${threadId}.txt`);
}

function arrivalFile(env) {
  return path.join(botRoot(env), 'digest', 'arrival.txt');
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
  const temp = file + '.tmp';
  await fs.writeFile(temp, JSON.stringify(pkg) + '\n', { mode: 0o600 });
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

export async function writeThreadContext(threadId, text, env = process.env) {
  const file = threadFile(threadId, env);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, String(text || '').trim() + '\n', { mode: 0o600 });
}

export async function writeArrival(text, env = process.env) {
  const file = arrivalFile(env);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, String(text || '').trim() + '\n', { mode: 0o600 });
}

export async function takeThreadPrefix(threadId, env = process.env) {
  if (!Number.isInteger(threadId) || threadId <= 1) return '';
  return takeFile(threadFile(threadId, env));
}

export async function takeArrivalPrefix(env = process.env) {
  return takeFile(arrivalFile(env));
}

async function takeFile(file) {
  try {
    const text = (await fs.readFile(file, 'utf8')).trim();
    await fs.unlink(file);
    return text;
  } catch (error) {
    if (error?.code === 'ENOENT') return '';
    throw error;
  }
}

function clip(text, max) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}
