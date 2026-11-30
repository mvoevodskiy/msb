/**
 * Один запуск: собрать выбранный набор и отдать его в выбранное хранилище.
 * Локально набор остаётся каталогом ~/backups/<kind>/. Облако получает отдельный архив того же kind.
 * Лишние облачные архивы этого набора снимаются по числу тарифа. Локальные 14 копий не трогаются.
 * Диалог: [route](../telegram/routes/backup.mjs). Проверка: [backup-snapshot](../../tests/backup-snapshot.test.mjs).
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { destinationById } from './destinations.mjs';
import { pruneRemoteCopies } from './schedule.mjs';
import { readPortalLimits } from '../providers/update/limits.mjs';
import { downloadGdrive, listGdriveCopies } from './destinations/gdrive.mjs';
import { downloadYandex, listYandexCopies } from './destinations/yandex.mjs';
import { KIND_IDS, KIND_TITLE, STORAGE_TITLE, assertKind, backupsRoot } from './kinds.mjs';
import { assertStamp, createSnapshot, latestSnapshot, listLocalSnapshots, restoreSnapshot } from './snapshot.mjs';
import { readConfig, updateConfig } from './store.mjs';

const execFileAsync = promisify(execFile);

export function publicError(err) {
  const text = String(err?.message || 'Не удалось сделать копию');
  if (/bearer|oauth|refresh|client_secret|token|secret/i.test(text)) return 'Не удалось. Доступ к хранилищу отклонён.';
  return text.slice(0, 350);
}

async function pack(dir, file) {
  await execFileAsync('tar', ['-C', dir, '-czf', file, '.']);
  await fs.chmod(file, 0o600);
  return file;
}

export async function runBackup({ kind, env = process.env, fetch, now }) {
  assertKind(kind);
  const cfg = await readConfig(env);
  const dest = destinationById(cfg.destination);
  if (!dest?.inDialog) throw new Error('Это хранилище недоступно');
  if (!dest.configured(cfg)) throw new Error('Своё облако не подключено');
  const snap = await createSnapshot({ kind, env, now });
  if (snap.count === 0) {
    await fs.rm(snap.dir, { recursive: true, force: true });
    return { ok: true, empty: true, message: `${KIND_TITLE[kind]}: файлов для копии нет` };
  }
  let archive;
  try {
    if (dest.id === 'local') return { ok: true, ...(await dest.store(snap, { env })) };
    archive = await pack(snap.dir, path.join(path.dirname(snap.dir), `${snap.stamp}-${kind}.tar.gz`));
    const stored = await dest.store(snap, { env, cfg, fetch, archive });
    let limits = null;
    try { limits = await readPortalLimits(env, fetch); } catch { limits = null; }
    if (limits?.backups) await pruneRemoteCopies({ storage: dest.id, kind, cfg, fetch, limits });
    return { ok: true, ...stored };
  } catch (err) {
    await fs.rm(snap.dir, { recursive: true, force: true });
    throw err;
  } finally {
    if (archive) await fs.rm(archive, { force: true });
    if (dest.id !== 'local') await fs.rm(snap.dir, { recursive: true, force: true });
  }
}

async function unpack(archive, dir) {
  const { stdout } = await execFileAsync('tar', ['-tzf', archive]);
  for (const line of String(stdout).split('\n')) {
    const name = line.trim().replace(/^\.\//, '');
    if (!name) continue;
    const norm = path.posix.normalize(name);
    if (name.startsWith('/') || norm.startsWith('..') || norm === '..') throw new Error('Некорректная копия');
  }
  await execFileAsync('tar', ['-C', dir, '-xzf', archive]);
}

export async function listCopies({ kind, env = process.env, fetch }) {
  assertKind(kind);
  const cfg = await readConfig(env);
  const items = await listLocalSnapshots(env, kind);
  const problems = [];
  if (cfg.yandex?.token) {
    try {
      items.push(...await listYandexCopies({ token: cfg.yandex.token, kind, fetch }));
    } catch (err) {
      problems.push(publicError(err));
    }
  }
  if (cfg.gdrive?.clientId && cfg.gdrive?.clientSecret && cfg.gdrive?.refreshToken) {
    try {
      items.push(...await listGdriveCopies({ creds: cfg.gdrive, kind, fetch }));
    } catch (err) {
      problems.push(publicError(err));
    }
  }
  items.sort((a, b) => b.stamp.localeCompare(a.stamp) || a.storage.localeCompare(b.storage));
  return { items, problems };
}

export async function restoreCopy({ kind, storage, stamp, env = process.env, fetch }) {
  assertKind(kind);
  assertStamp(stamp);
  if (!STORAGE_TITLE[storage]) throw new Error('Это хранилище недоступно');
  if (storage === 'local') {
    const dir = path.join(backupsRoot(env), kind, stamp);
    const result = await restoreSnapshot(dir, { kind, env });
    return { message: `${KIND_TITLE[kind]}: возвращена копия ${stamp} (локально)`, ...result };
  }
  const cfg = await readConfig(env);
  const work = path.join(backupsRoot(env), '.work', `restore-${stamp}-${kind}-${storage}`);
  const archive = path.join(work, 'archive.tar.gz');
  await fs.mkdir(work, { recursive: true, mode: 0o700 });
  await fs.chmod(path.dirname(work), 0o700);
  await fs.chmod(work, 0o700);
  try {
    if (storage === 'yandex') {
      if (!cfg.yandex?.token) throw new Error('Яндекс.Диск не подключён');
      await downloadYandex({ token: cfg.yandex.token, kind, stamp, file: archive, fetch });
    } else {
      if (!cfg.gdrive?.refreshToken) throw new Error('Google Drive не подключён');
      await downloadGdrive({ creds: cfg.gdrive, kind, stamp, file: archive, fetch });
    }
    await unpack(archive, work);
    const result = await restoreSnapshot(work, { kind, env });
    return { message: `${KIND_TITLE[kind]}: возвращена копия ${stamp} (${STORAGE_TITLE[storage]})`, ...result };
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
}

export async function restoreLatest({ kind, env = process.env }) {
  const found = await latestSnapshot(env, kind);
  if (!found) throw new Error(`${KIND_TITLE[kind]}: локальной копии нет`);
  return restoreCopy({ kind, storage: 'local', stamp: found.stamp, env });
}

export async function backupStatus(env = process.env) {
  const cfg = await readConfig(env);
  const latest = {};
  for (const kind of KIND_IDS) latest[kind] = (await latestSnapshot(env, kind))?.stamp || null;
  return {
    destination: cfg.destination,
    localRoot: backupsRoot(env),
    yandex: Boolean(cfg.yandex?.token),
    gdrive: Boolean(cfg.gdrive?.clientId && cfg.gdrive?.clientSecret && cfg.gdrive?.refreshToken),
    latest,
  };
}

export async function selectDestination(id, { env }) {
  const dest = destinationById(id);
  if (!dest?.inDialog) throw new Error('Это хранилище недоступно');
  const cfg = await readConfig(env);
  if (!dest.configured(cfg)) throw new Error('Своё облако не подключено');
  await updateConfig(env, current => ({ ...current, destination: id }));
}
