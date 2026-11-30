import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { readUpdatesState, writeUpdatesState } from './core-id.mjs';
import { resolveExtInstallTarget } from './safe-path.mjs';
import { msbRoot } from '../paths.mjs';
import profile from '../../../shared/profile.cjs';

const PRESERVE = ['bots/', 'workspace/', '.env', 'bots'];

function cfg(env = process.env) {
  return {
    url: (profile.envValue(env, 'MSB_UPDATES_URL') || '').replace(/\/$/, ''),
    token: profile.envValue(env, 'MSB_UPDATES_TOKEN') || '',
    auto: profile.envValue(env, 'MSB_UPDATES_AUTO') === '1',
  };
}

async function api(c, pathname) {
  if (!c.url || !c.token) throw new Error('MSB_UPDATES_URL/TOKEN not set');
  const res = await fetch(`${c.url}${pathname}`, {
    headers: { authorization: `Bearer ${c.token}` },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = new Error(data.error || res.statusText);
    error.code = data.error || 'archive_error';
    throw error;
  }
  return data;
}

async function downloadBlob(c, sha256) {
  if (!c.url || !c.token) throw new Error('MSB_UPDATES_URL/TOKEN not set');
  const res = await fetch(`${c.url}/v1/service/archive/blobs/${sha256}`, {
    headers: { authorization: `Bearer ${c.token}` },
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    const error = new Error(data.error || `asset ${sha256}: ${res.status}`);
    error.code = data.error || 'archive_error';
    throw error;
  }
  return Buffer.from(await res.arrayBuffer());
}

function refusePreserved(files) {
  for (const file of files) {
    const rel = String(file.path || '').replace(/\\/g, '/');
    for (const bad of PRESERVE) {
      if (rel === bad || rel.startsWith(`${bad}/`) || rel.startsWith('bots/')) {
        throw Object.assign(new Error(`refuse preserve path: ${rel}`), { code: 'preserve_path' });
      }
    }
  }
}

export async function check(env = process.env, home = env.HOME || os.homedir()) {
  const c = cfg(env);
  const state = await readUpdatesState(home, env);
  try {
    const archive = await api(c, '/v1/service/archive');
    return {
      applied_version: state.applied_core_version,
      archive_version: archive.version || null,
      updates: true,
      update_available: Boolean(archive.version && archive.version !== state.applied_core_version),
    };
  } catch (err) {
    if (err.code !== 'archive_refused') throw err;
    return {
      applied_version: state.applied_core_version,
      archive_version: null,
      updates: false,
      update_available: false,
    };
  }
}

export async function applyExt(env = process.env, home = env.HOME || os.homedir()) {
  const c = cfg(env);
  const archive = await api(c, '/v1/service/archive');
  const files = Array.isArray(archive.files) ? archive.files : [];
  refusePreserved(files);
  const live = msbRoot(home, env);
  const entries = await Promise.all(files.map(async file => [file, await resolveExtInstallTarget(live, file.path)]));
  const blobs = [];
  for (const [file, dest] of entries) {
    const buf = await downloadBlob(c, file.sha256);
    const digest = crypto.createHash('sha256').update(buf).digest('hex');
    if (digest !== file.sha256) throw new Error(`hash mismatch ${file.path}`);
    blobs.push({ file, dest, buf });
  }
  const state = await readUpdatesState(home, env);
  const nextPaths = new Set(files.map(file => file.path));
  for (const rel of state.applied_paths || []) {
    if (nextPaths.has(rel)) continue;
    let dest = null;
    try {
      dest = await resolveExtInstallTarget(live, rel);
    } catch {
      dest = null;
    }
    if (dest) await fsp.rm(dest, { force: true });
  }
  for (const { file, dest, buf } of blobs) {
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await fsp.writeFile(dest, buf, { mode: parseInt(file.mode || '644', 8) });
  }
  await writeUpdatesState({
    applied_core_version: archive.version || null,
    applied_ext_version: null,
    applied_paths: files.map(file => file.path),
  }, home, env);
  return { ok: true, version: archive.version || null, updates: true };
}

export async function main(argv = process.argv.slice(2)) {
  const cmd = argv[0] || 'check';
  if (cmd === 'check') {
    console.log(JSON.stringify(await check(), null, 2));
    return;
  }
  if (cmd === 'apply') {
    console.log(JSON.stringify(await applyExt(), null, 2));
    return;
  }
  throw new Error(`unknown command ${cmd}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err.message || err);
    process.exit(1);
  });
}
