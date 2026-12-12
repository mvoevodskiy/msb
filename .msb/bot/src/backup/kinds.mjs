/**
 * Три физических набора резервной копии. Код бота и системные юниты сюда не входят:
 * их возвращает внешняя выкладка.
 * Проекты, workspace и параметры ботов не делят каталог назначения.
 * Снимок: [snapshot](./snapshot.mjs). Диалог: [backup screen](../telegram/screens/backup.mjs).
 * Проверка: [backup-snapshot](../../tests/backup-snapshot.test.mjs).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { physicalFilePath } from '../../shared/physical-file-path.mjs';
import { homeDir, msbRoot, workspaceDir } from '../paths.mjs';

export const KIND_IDS = Object.freeze(['projects', 'workspace', 'bot']);

export const KIND_TITLE = Object.freeze({
  projects: 'Проекты',
  workspace: 'Workspace',
  bot: 'Параметры ботов',
});

export const KIND_CODE = Object.freeze({ projects: 'p', workspace: 'w', bot: 'b' });
export const CODE_KIND = Object.freeze({ p: 'projects', w: 'workspace', b: 'bot' });
export const STORAGE_CODE = Object.freeze({ local: 'l', yandex: 'y', gdrive: 'g' });
export const CODE_STORAGE = Object.freeze({ l: 'local', y: 'yandex', g: 'gdrive' });
export const STORAGE_TITLE = Object.freeze({
  local: 'локально',
  yandex: 'Яндекс.Диск',
  gdrive: 'Google Drive',
});

export function assertKind(kind) {
  if (!KIND_IDS.includes(kind)) throw new Error('Неизвестный набор копии');
  return kind;
}

export function backupsRoot(env = process.env) {
  return path.join(homeDir(env), 'backups');
}

export function isInside(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

async function treeDirectory(dir, restore) {
  try {
    const st = await fs.lstat(dir);
    if (st.isSymbolicLink() && restore) {
      const target = path.resolve(path.dirname(dir), await fs.readlink(dir));
      return physicalFilePath(target);
    }
    return st.isSymbolicLink() || st.isDirectory() ? fs.realpath(dir) : null;
  } catch (err) {
    if (err.code === 'ENOENT') return restore ? physicalFilePath(path.resolve(dir)) : null;
    throw err;
  }
}

/** Каталоги, которые этот набор не имеет права захватить вместе со своим деревом. */
export async function resolveLayout(kind, env = process.env, { restore = false } = {}) {
  assertKind(kind);
  const home = homeDir(env);
  const backups = backupsRoot(env);
  const workspace = await treeDirectory(workspaceDir(env), restore);
  const projects = workspace ? path.join(path.dirname(workspace), 'projects') : null;
  if (kind === 'workspace') {
    return {
      kind,
      trees: workspace ? [{ label: 'workspace', dir: workspace, exclude: [projects, backups].filter(Boolean) }] : [],
      files: [],
    };
  }
  if (kind === 'projects') {
    const dir = projects ? await treeDirectory(projects, restore) : null;
    return {
      kind,
      trees: dir ? [{ label: 'projects', dir, exclude: [workspace, backups].filter(Boolean) }] : [],
      files: [],
    };
  }
  const root = msbRoot(env);
  const exclude = [workspace, projects, backups].filter(Boolean);
  const trees = [
    { label: 'bots', dir: path.join(root, 'bots'), exclude, skipCwd: true },
    { label: 'autonomy', dir: path.join(root, 'autonomy'), exclude },
    { label: 'local', dir: path.join(root, 'local'), exclude },
    { label: 'codex-sessions', dir: path.join(home, '.codex', 'sessions'), exclude },
  ];
  const files = [
    ['env', path.join(root, '.env')],
    ['backup-config', path.join(root, 'backup', 'config.json')],
    ['codex-auth', path.join(home, '.codex', 'auth.json')],
    ['codex-config', path.join(home, '.codex', 'config.toml')],
    ['codex-state', path.join(home, '.codex', 'state_5.sqlite')],
    ['codex-threads', path.join(home, '.codex', 'thread_history_1.sqlite')],
    ['codex-goals', path.join(home, '.codex', 'goals_1.sqlite')],
    ['codex-memories', path.join(home, '.codex', 'memories_1.sqlite')],
    ['claude-json', path.join(home, '.claude.json')],
    ['claude-settings', path.join(home, '.claude', 'settings.json')],
  ].map(([label, file]) => ({ label, file }));
  return { kind, trees, files };
}
