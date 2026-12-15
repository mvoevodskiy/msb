// Удаление тестовых данных Портала после e2e (tools/e2e/client-journey.mjs).
// Только установка, чья почта в контактах — e2e+<код>@example.com; сервер уже удалён, авторизация агента
// уже возвращена. Записи не стираются, а переносятся в <data>/e2e-trash/<id>-<время>/ (0700, файлы 0600).
// Проверка: tests/e2e-purge.test.mjs.

import fsp from 'node:fs/promises';
import path from 'node:path';
import { readJson, writeJsonAtomic } from '../util.mjs';

export const E2E_EMAIL = /^(?:e2e\+[a-z0-9-]{1,40}@example\.com|mvoevodskiy\+e2e-[a-z0-9-]{1,40}@mail\.grokbot\.com)$/i;

function coded(status, code) {
  return Object.assign(new Error(code), { code, status });
}

function mine(row, id) {
  return Boolean(row && typeof row === 'object' && (row.installation_id === id || row.installationId === id));
}

/** Делит JSON на оставшееся и снятое: строки массивов и ключи объектов этой установки. */
export function splitJson(value, id) {
  if (Array.isArray(value)) {
    const keep = [];
    const taken = [];
    for (const row of value) (mine(row, id) ? taken : keep).push(row);
    return { keep, taken, changed: taken.length > 0 };
  }
  if (value && typeof value === 'object') {
    const keep = {};
    const taken = {};
    let changed = false;
    for (const [key, row] of Object.entries(value)) {
      if (key === id || mine(row, id)) { taken[key] = row; changed = true; } else keep[key] = row;
    }
    return { keep, taken, changed };
  }
  return { keep: value, taken: null, changed: false };
}

async function moveFile(from, toDir) {
  try {
    await fsp.rename(from, path.join(toDir, path.basename(from)));
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}

export async function purgeTestInstallation(ctx, installationId) {
  const id = String(installationId || '');
  if (!/^site_[a-f0-9]{16}$/.test(id)) throw coded(400, 'bad_installation');
  const dataDir = ctx.config?.dataDir;
  if (!dataDir || !ctx.clients) throw coded(503, 'not_ready');
  const contact = ctx.contacts ? await ctx.contacts.get(id) : null;
  if (!E2E_EMAIL.test(String(contact?.email || ''))) throw coded(409, 'not_test_data');
  const rec = await ctx.clients.getInstallation(id);
  if (rec?.provider_server_id && rec.status !== 'deleted') throw coded(409, 'server_still_exists');
  if (ctx.agentAuth && (await ctx.agentAuth.assignedTo(id)).length) throw coded(409, 'auth_still_assigned');
  const released = [];
  for (const kind of ['servers', 'models', 'bots']) {
    const result = ctx.pools?.release ? await ctx.pools.release(kind, id).catch(() => null) : null;
    if (result?.released) released.push(kind + ':' + result.id);
  }
  const trash = path.join(dataDir, 'e2e-trash', id + '-' + Date.now());
  await fsp.mkdir(trash, { recursive: true, mode: 0o700 });
  const moved = [];
  if (await moveFile(path.join(dataDir, 'installations', id + '.json'), trash)) moved.push('installation');
  if (await moveFile(path.join(dataDir, 'install-secrets', id + '.json'), trash)) moved.push('install-secret');
  const intentDir = path.join(dataDir, 'intents');
  for (const name of await fsp.readdir(intentDir).catch(() => [])) {
    if (!name.endsWith('.json')) continue;
    const row = await readJson(path.join(intentDir, name), null);
    if (mine(row, id) && await moveFile(path.join(intentDir, name), trash)) moved.push('intent:' + name.replace(/\.json$/, ''));
  }
  const jobsDir = path.join(dataDir, 'jobs');
  for (const name of await fsp.readdir(jobsDir).catch(() => [])) {
    if (!name.endsWith('.json') || name === 'deliveries.json') continue;
    const file = path.join(jobsDir, name);
    const data = await readJson(file, null);
    const parts = splitJson(data, id);
    if (!parts.changed) continue;
    await writeJsonAtomic(path.join(trash, 'jobs-' + name), parts.taken);
    await writeJsonAtomic(file, parts.keep);
    moved.push('jobs/' + name);
  }
  return { purged: true, installation_id: id, released, moved };
}
