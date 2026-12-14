/**
 * Old workspace readiness and non-overwriting bootstrap completion. The exact
 * shipped cold-install seed is not an owner identity; compare bytes before
 * allowing an introduction, and treat all other files as owner data. A scoped
 * active attempt remains unfinished until its completion marker is published;
 * partial model writes are preserved but cannot bypass guarded finalization.
 * Used by [Codex introduction](./codex-bootstrap.mjs) and verified through
 * [Telegram/native shim](../../tests/codex-bootstrap.test.mjs).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

const marker = '.iia-bootstrapped';
// bootstrap/workspace-seed/SOUL.md revisions that were ever shipped. Append the
// current one alongside the shipped seed and its real-seed test (older installs
// still hold an earlier untouched seed); never identify user files by name alone.
export const STOCK_SOULS = [
  { size: 9976, sha256: '752a3a710a7fd15fc72ef3ad2aa5546b7e049ba69efc42e5cc4bbb4f9e023b28' },
  { size: 10877, sha256: '91664c81451d41836cde19cb2e1a0ca8edfde3ee0ece8b750fa10e9b9e0a12d4' },
  { size: 11101, sha256: '5be43fc5c74af1b2082e66f3330eb76acef029b90751abd4dd29ae9700d64e7a' },
];
const ownerFiles = ['USER.md', 'MEMORY.md', 'MISSION.md', 'GOALS.md', 'PROJECTS.md', 'PREFERENCES.md', 'LEARNED.md', 'IDENTITY.md'];

async function exists(file) {
  try {
    await fs.access(file);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    if (error.code === 'EACCES' || error.code === 'EPERM') return true;
    throw error;
  }
}

async function hasEntries(directory, { ignoreSeedPlaceholder = false } = {}) {
  try {
    const entries = await fs.readdir(directory);
    if (!entries.length) return false;
    if (ignoreSeedPlaceholder && entries.length === 1 && entries[0] === '.gitkeep') {
      const placeholder = await fs.lstat(path.join(directory, '.gitkeep'));
      if (placeholder.isFile() && placeholder.size === 0) return false;
    }
    return true;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    if (error.code === 'EACCES' || error.code === 'EPERM') return true;
    throw error;
  }
}

export const bootstrapMarkerExists = workspace => exists(path.join(workspace, marker));
async function identityKind(workspace) {
  const file = path.join(workspace, 'SOUL.md');
  try {
    const info = await fs.lstat(file);
    // A user file, symlink or directory must retain the old ready behaviour.
    if (!info.isFile() || !STOCK_SOULS.some(seed => seed.size === info.size)) return 'owner';
    const digest = createHash('sha256').update(await fs.readFile(file)).digest('hex');
    return STOCK_SOULS.some(seed => seed.size === info.size && seed.sha256 === digest) ? 'seed' : 'owner';
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return 'missing';
    if (error.code === 'EACCES' || error.code === 'EPERM') return 'owner';
    throw error;
  }
}

export const bootstrapIdentityExists = async workspace => await identityKind(workspace) === 'owner';

export async function bootstrapWorkspaceReady(workspace, { introductionActive = false } = {}) {
  if (await bootstrapMarkerExists(workspace)) return true;
  // The caller already matched this attempt's chat/topic, workspace and native
  // profile. A model may write SOUL before failing, stopping or waiting for its
  // private summary. Only a successful checkpoint may finalize that identity.
  if (introductionActive) return false;
  const identity = await identityKind(workspace);
  if (identity === 'owner') return true;
  if (identity === 'seed') {
    for (const name of ownerFiles) if (await exists(path.join(workspace, name))) return true;
  }
  return await hasEntries(path.join(workspace, 'memory'), { ignoreSeedPlaceholder: identity === 'seed' }) ||
    await hasEntries(path.join(workspace, 'knowledge'));
}

export const WORKSPACE_DEFAULTS = {
  'CLAUDE.md': '# Мои правила\n\nЗдесь можно записать персональные настройки работы.\n',
  'MEMORY.md': '# Память\n\n## Факты\n\n## Предпочтения\n\n## Важные решения\n',
  'MISSION.md': '# Миссия\n\nЗачем ты здесь и что строишь.\n',
  'GOALS.md': '# Цели\n\nТекущие цели с приоритетами и сроками.\n',
  'PROJECTS.md': '# Проекты\n\nАктивные проекты, стек, статус и следующие шаги.\n',
  'PREFERENCES.md': '# Предпочтения\n\nСтиль общения, рабочие часы и ограничения.\n',
  'LEARNED.md': '# Что я узнал\n\nРабочие выводы агента.\n',
};

async function createFile(staging, workspace, name, text) {
  const temporary = path.join(staging, name);
  await fs.writeFile(temporary, text, { flag: 'wx', mode: 0o600 });
  try {
    await fs.link(temporary, path.join(workspace, name));
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
}

async function createDirectory(file) {
  try {
    await fs.mkdir(file, { mode: 0o700 });
    return true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return (await fs.lstat(file)).isDirectory();
  }
}

export async function finishBootstrapWorkspace(workspace, { fallback, signal }) {
  signal?.throwIfAborted();
  await fs.mkdir(workspace, { recursive: true });
  const staging = await fs.mkdtemp(path.join(workspace, '.bootstrap-'));
  try {
    if (fallback) {
      await createFile(staging, workspace, 'SOUL.md',
        '# Личность\n\nСтиль: прямой, по делу\nТон: дружелюбный, профессиональный\nЯзык: русский\n');
    }
    for (const directory of ['memory', 'knowledge']) {
      signal?.throwIfAborted();
      await createDirectory(path.join(workspace, directory));
    }
    if (await createDirectory(path.join(workspace, '.claude'))) {
      await createDirectory(path.join(workspace, '.claude', 'skills'));
    }
    for (const [name, text] of Object.entries(WORKSPACE_DEFAULTS)) {
      signal?.throwIfAborted();
      await createFile(staging, workspace, name, text);
    }
    signal?.throwIfAborted();
    await createFile(staging, workspace, marker, new Date().toISOString() + '\n');
  } finally {
    await fs.rm(staging, { recursive: true, force: true }).catch(error => {
      console.error('[msb/bootstrap] could not clean staging:', error.code || error.name);
    });
  }
}
