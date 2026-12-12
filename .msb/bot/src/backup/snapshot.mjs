/**
 * Снимок одного набора в отдельный каталог и возврат только в свои пути.
 * Чужой kind не записывается. SQLite снимается через VACUUM INTO.
 * Вызов: [run](./run.mjs). Проверка: [backup-snapshot](../../tests/backup-snapshot.test.mjs).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assertKind, backupsRoot, isInside, resolveLayout } from './kinds.mjs';

export const STAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{6}Z$/;

export function assertStamp(stamp) {
  if (!STAMP_RE.test(stamp)) throw new Error('Некорректная копия');
  return stamp;
}
const SQLITE_EXT = new Set(['.sqlite', '.sqlite3', '.db']);

export function stampOf(date) {
  return `${date.toISOString().slice(0, 19).replace(/:/g, '')}Z`;
}

const DEPENDENCY_LOCKS = new Set([
  'yarn.lock', 'bun.lock', 'deno.lock', 'Cargo.lock', 'poetry.lock', 'uv.lock', 'Pipfile.lock', 'pdm.lock',
  'Gemfile.lock', 'composer.lock', 'pubspec.lock', 'mix.lock', 'Podfile.lock', 'packages.lock.json',
  'flake.lock', '.terraform.lock.hcl',
]);

function skipName(name, rel, kind) {
  if (kind !== 'bot' && DEPENDENCY_LOCKS.has(name) && !rel.split('/').includes('.git')) return false;
  return name === 'node_modules' || name === '.work'
    || name.endsWith('.tmp') || name.endsWith('.lock') || name.includes('.lock.')
    || name.endsWith('-wal') || name.endsWith('-shm') || name.endsWith('-journal');
}

function cwdBind(rel) {
  return rel.split('/').includes('cwd');
}

export function safeRel(rel) {
  if (typeof rel !== 'string' || rel === '' || rel.includes('\0') || path.isAbsolute(rel)) {
    throw new Error('Некорректная копия');
  }
  const norm = path.posix.normalize(rel.split(path.sep).join('/'));
  if (norm === '.' || norm.startsWith('../') || norm === '..' || path.posix.isAbsolute(norm)) {
    throw new Error('Некорректная копия');
  }
  return norm;
}

async function realOrNull(dir) {
  try { return await fs.realpath(dir); } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

async function copyBytes(src, dest) {
  await fs.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
  if (SQLITE_EXT.has(path.extname(src))) {
    const db = new DatabaseSync(src);
    try { db.prepare('VACUUM INTO ?').run(dest); }
    finally { db.close(); }
  } else {
    await fs.copyFile(src, dest);
  }
  await fs.chmod(dest, 0o600);
}

async function walk(dir, payload, rel, spec, manifest, excludeReal) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of entries) {
    const childRel = rel ? `${rel}/${ent.name}` : ent.name;
    const abs = path.join(dir, ent.name);
    if (skipName(ent.name, childRel, manifest.kind) || (spec.skipCwd && cwdBind(childRel)) || ent.isSymbolicLink()) {
      manifest.skipped.push({ label: spec.label, rel: childRel, reason: ent.isSymbolicLink() ? 'symlink' : 'excluded' });
      continue;
    }
    if (ent.isDirectory()) {
      const real = await realOrNull(abs);
      if (excludeReal.some(root => isInside(root, abs) || (real && isInside(root, real)))) {
        manifest.skipped.push({ label: spec.label, rel: childRel, reason: 'other-kind' });
        continue;
      }
      await walk(abs, payload, childRel, spec, manifest, excludeReal);
      continue;
    }
    if (!ent.isFile()) continue;
    const dest = path.join(payload, childRel);
    const mode = (await fs.lstat(abs)).mode & 0o777;
    await copyBytes(abs, dest);
    manifest.entries.push({ scope: 'tree', label: spec.label, rel: childRel, mode });
  }
}

export async function createSnapshot({ kind, env = process.env, now = new Date() }) {
  assertKind(kind);
  const layout = await resolveLayout(kind, env);
  const stamp = stampOf(now);
  const root = backupsRoot(env);
  const dir = path.join(root, '.work', `${stamp}-${kind}`);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.chmod(root, 0o700);
  await fs.chmod(path.dirname(dir), 0o700);
  await fs.chmod(dir, 0o700);
  const manifest = { format: 1, kind, createdAt: now.toISOString(), entries: [], skipped: [] };
  for (const spec of layout.trees) {
    const own = await realOrNull(spec.dir);
    const excludeReal = [];
    for (const root of spec.exclude || []) {
      if (!root) continue;
      const resolved = path.resolve(root);
      if (!own || path.resolve(own) !== resolved) excludeReal.push(resolved);
      const real = await realOrNull(root);
      if (real && real !== own) excludeReal.push(real);
    }
    const payload = path.join(dir, 'payload', 'trees', spec.label);
    await fs.mkdir(payload, { recursive: true, mode: 0o700 });
    if (await realOrNull(spec.dir)) await walk(spec.dir, payload, '', spec, manifest, excludeReal);
  }
  for (const spec of layout.files) {
    let st;
    try { st = await fs.lstat(spec.file); } catch (err) {
      if (err.code === 'ENOENT') continue;
      throw err;
    }
    if (!st.isFile()) continue;
    const dest = path.join(dir, 'payload', 'files', spec.label);
    await copyBytes(spec.file, dest);
    manifest.entries.push({ scope: 'file', label: spec.label, mode: st.mode & 0o777 });
  }
  await fs.writeFile(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  return { dir, stamp, kind, count: manifest.entries.length };
}

export async function pruneBackups(root, kind, keep) {
  assertKind(kind);
  const dir = path.join(root, kind);
  let names = [];
  try { names = await fs.readdir(dir); } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }
  const stamps = names.filter(name => STAMP_RE.test(name)).sort();
  const extra = stamps.slice(0, Math.max(0, stamps.length - keep));
  for (const name of extra) await fs.rm(path.join(dir, name), { recursive: true, force: true });
}

export async function listLocalSnapshots(env, kind) {
  assertKind(kind);
  const dir = path.join(backupsRoot(env), kind);
  let names = [];
  try { names = await fs.readdir(dir); } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  return names.filter(name => STAMP_RE.test(name)).sort().reverse()
    .map(stamp => ({ storage: 'local', kind, stamp }));
}

export async function latestSnapshot(env, kind) {
  const found = (await listLocalSnapshots(env, kind))[0];
  return found ? { stamp: found.stamp, dir: path.join(backupsRoot(env), kind, found.stamp) } : null;
}

function restoreMode(kind, mode) {
  const bits = Number(mode) & 0o777;
  if (kind === 'bot') return (bits & 0o700) || 0o600;
  return bits || 0o600;
}

export async function restoreSnapshot(snapshotDir, { kind, env = process.env }) {
  assertKind(kind);
  const manifest = JSON.parse(await fs.readFile(path.join(snapshotDir, 'manifest.json'), 'utf8'));
  if (manifest.format !== 1 || manifest.kind !== kind) throw new Error('Эта копия другого набора');
  const layout = await resolveLayout(kind, env, { restore: true });
  const trees = new Map(layout.trees.map(item => [item.label, item.dir]));
  const files = new Map(layout.files.map(item => [item.label, item.file]));
  const payload = path.join(snapshotDir, 'payload');
  for (const entry of manifest.entries || []) {
    if (entry.scope === 'file') {
      const target = files.get(entry.label);
      if (!target) throw new Error('Некорректная копия');
      const src = path.join(payload, 'files', entry.label);
      if (!isInside(path.join(payload, 'files'), src)) throw new Error('Некорректная копия');
      await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await fs.copyFile(src, target);
      await fs.chmod(target, restoreMode(kind, entry.mode));
      continue;
    }
    if (entry.scope !== 'tree') throw new Error('Некорректная копия');
    const root = trees.get(entry.label);
    if (!root) throw new Error('Некорректная копия');
    const rel = safeRel(entry.rel);
    const src = path.resolve(payload, 'trees', entry.label, rel);
    const dest = path.resolve(root, rel);
    if (!isInside(path.join(payload, 'trees', entry.label), src) || !isInside(root, dest)) {
      throw new Error('Некорректная копия');
    }
    await fs.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
    await fs.copyFile(src, dest);
    await fs.chmod(dest, restoreMode(kind, entry.mode));
  }
  return { kind, count: (manifest.entries || []).length };
}
