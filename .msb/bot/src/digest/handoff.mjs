/**
 * Входящий перенос контекста в бота, который откроет тему.
 * Исходный журнал не переписывается. Пакет ждёт в inbox, пока бот не на связи.
 * Кладёт текст [topic handoff](../telegram/topic-native.mjs) и следующий ход.
 * Проверки: [digest-board](../../tests/digest-board.test.mjs).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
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
  await fs.writeFile(path.join(dir, `${pkg.id}.json`), `${JSON.stringify(pkg)}\n`, { mode: 0o600 });
  return pkg;
}

export async function applyInbox(env, deps) {
  const dir = inboxDir(env);
  let names = [];
  try { names = (await fs.readdir(dir)).filter(name => name.endsWith('.json')); }
  catch (error) { if (error?.code === 'ENOENT') return []; throw error; }
  const done = [];
  for (const name of names) {
    const file = path.join(dir, name);
    const pkg = JSON.parse(await fs.readFile(file, 'utf8'));
    const applied = await deliverPackage(pkg, deps, env);
    if (!applied) continue;
    await fs.unlink(file);
    done.push(pkg.id);
  }
  return done;
}

export async function deliverPackage(pkg, deps, env = process.env) {
  const text = packageText(pkg);
  if (pkg.destThreadId) {
    await deps.writeExisting(pkg.destThreadId, text);
    await deps.send(pkg.destThreadId, text);
    return true;
  }
  if (pkg.create && deps.createTopic) {
    const name = clip(pkg.claim, 60);
    const threadId = await deps.createTopic(name, text);
    if (!threadId) return false;
    await deps.send(threadId, text);
    return true;
  }
  if (deps.writeArrival) {
    await deps.writeArrival(text);
    await deps.send(null, text);
    return true;
  }
  return false;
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
