import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { listCopies, restoreCopy, restoreLatest, runBackup } from '../src/backup/run.mjs';
import { restoreSnapshot } from '../src/backup/snapshot.mjs';
import { updateConfig, writeConfig } from '../src/backup/store.mjs';

async function fixture() {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'msb-backup-'));
  const workspace = path.join(home, 'workspace');
  const projects = path.join(home, 'projects', 'demo');
  const bot = path.join(home, '.msb', 'bots', 'default');
  await fs.mkdir(projects, { recursive: true });
  await fs.mkdir(path.join(workspace, 'node_modules', 'pkg'), { recursive: true });
  await fs.mkdir(path.join(bot, 'cwd'), { recursive: true });
  await fs.mkdir(path.join(home, '.msb', 'bot'), { recursive: true });
  await fs.mkdir(path.join(home, '.msb', 'local', 'ext', 'mine'), { recursive: true });
  await fs.mkdir(path.join(home, '.codex'), { recursive: true });
  await fs.writeFile(path.join(workspace, 'SOUL.md'), 'soul-v1\n');
  await fs.writeFile(path.join(workspace, 'node_modules', 'pkg', 'index.js'), 'module\n');
  await fs.writeFile(path.join(projects, 'readme.txt'), 'project-v1\n');
  await fs.writeFile(path.join(home, '.msb', '.env'), 'BOT_TOKEN=secret\n', { mode: 0o600 });
  await fs.writeFile(path.join(home, '.msb', 'bot', 'index.js'), 'core-code\n');
  await fs.writeFile(path.join(bot, 'state.json'), '{"timezone":"Europe/Moscow"}\n');
  await fs.writeFile(path.join(bot, 'cwd', 'LEAK.txt'), 'workspace-through-bind\n');
  await fs.writeFile(path.join(home, '.msb', 'local', 'ext', 'mine', 'pack.json'), '{"id":"mine"}\n');
  await fs.writeFile(path.join(home, '.codex', 'auth.json'), '{"tokens":"codex"}\n', { mode: 0o600 });
  const db = new DatabaseSync(path.join(bot, 'notes.sqlite'));
  db.exec('CREATE TABLE notes (body TEXT)');
  db.prepare('INSERT INTO notes VALUES (?)').run('remember');
  db.close();
  const env = {
    HOME: home,
    MSB_BOT_ID: 'default',
    MSB_RUNTIME_PROFILE: 'msb',
    MSB_WORKSPACE_DIR: workspace,
  };
  return { home, workspace, env, async remove() { await fs.rm(home, { recursive: true, force: true }); } };
}

async function filesUnder(dir) {
  const out = [];
  async function walk(current) {
    let entries = [];
    try { entries = await fs.readdir(current, { withFileTypes: true }); } catch (err) {
      if (err.code === 'ENOENT') return;
      throw err;
    }
    for (const ent of entries) {
      const abs = path.join(current, ent.name);
      if (ent.isDirectory()) await walk(abs);
      else if (ent.isFile()) out.push(abs);
    }
  }
  await walk(dir);
  return out;
}

async function payloadText(home, kind) {
  const root = path.join(home, 'backups', kind);
  const stamp = (await fs.readdir(root)).sort().at(-1);
  const files = await filesUnder(path.join(root, stamp, 'payload'));
  const text = new Map();
  for (const file of files) text.set(path.relative(path.join(root, stamp, 'payload'), file), await fs.readFile(file, 'utf8'));
  return text;
}

test('three kinds stay in separate directories', async () => {
  const fx = await fixture();
  try {
    for (const kind of ['projects', 'workspace', 'bot']) {
      const result = await runBackup({ kind, env: fx.env, now: new Date('2026-11-25T07:00:00Z') });
      assert.equal(result.ok, true);
    }
    const projects = await payloadText(fx.home, 'projects');
    const workspace = await payloadText(fx.home, 'workspace');
    const bot = await payloadText(fx.home, 'bot');
    assert.deepEqual([...projects.values()], ['project-v1\n']);
    assert.equal(workspace.get(path.join('trees', 'workspace', 'SOUL.md')), 'soul-v1\n');
    assert.equal([...workspace.keys()].some(name => name.includes('node_modules')), false);
    assert.equal([...workspace.values()].includes('project-v1\n'), false);
    assert.equal([...projects.values()].includes('soul-v1\n'), false);
    assert.equal(bot.get(path.join('files', 'env')), 'BOT_TOKEN=secret\n');
    assert.match(bot.get(path.join('trees', 'bots', 'default', 'state.json')), /Europe\/Moscow/);
    assert.equal(bot.get(path.join('trees', 'local', 'ext', 'mine', 'pack.json')), '{"id":"mine"}\n');
    assert.equal([...bot.values()].includes('core-code\n'), false);
    assert.equal([...bot.values()].includes('workspace-through-bind\n'), false);
    assert.equal([...bot.values()].includes('soul-v1\n'), false);
    const copy = new DatabaseSync(path.join(fx.home, 'backups', 'bot', '2026-11-25T070000Z', 'payload', 'trees', 'bots', 'default', 'notes.sqlite'), { readOnly: true });
    try { assert.equal(copy.prepare('SELECT body FROM notes').get().body, 'remember'); }
    finally { copy.close(); }
    const mode = (await fs.stat(path.join(fx.home, 'backups', 'bot', '2026-11-25T070000Z', 'payload', 'files', 'env'))).mode;
    assert.equal(mode & 0o077, 0);
  } finally { await fx.remove(); }
});

test('project backup restores dependency lockfiles and skips transient Git locks', async t => {
  const fx = await fixture();
  t.after(() => fx.remove());
  const project = path.join(fx.home, 'projects', 'demo');
  const dependencyLock = path.join(project, 'Cargo.lock');
  const gitLock = path.join(project, '.git', 'index.lock');
  const runtimeLock = path.join(project, 'runtime.lock');
  await fs.mkdir(path.dirname(gitLock), { recursive: true });
  await fs.writeFile(dependencyLock, 'version = 4');
  await fs.writeFile(gitLock, 'in progress');
  await fs.writeFile(runtimeLock, 'pid=42');
  await runBackup({ kind: 'projects', env: fx.env });
  await fs.unlink(dependencyLock);
  await fs.unlink(gitLock);
  await fs.unlink(runtimeLock);
  await restoreLatest({ kind: 'projects', env: fx.env });
  assert.equal(await fs.readFile(dependencyLock, 'utf8'), 'version = 4');
  await assert.rejects(fs.access(gitLock), { code: 'ENOENT' });
  await assert.rejects(fs.access(runtimeLock), { code: 'ENOENT' });
});

test('restore touches only the requested kind', async () => {
  const fx = await fixture();
  try {
    await runBackup({ kind: 'workspace', env: fx.env, now: new Date('2026-11-25T07:00:00Z') });
    await runBackup({ kind: 'projects', env: fx.env, now: new Date('2026-11-25T07:00:01Z') });
    await runBackup({ kind: 'bot', env: fx.env, now: new Date('2026-11-25T07:00:02Z') });
    await fs.writeFile(path.join(fx.workspace, 'SOUL.md'), 'changed-soul\n');
    await fs.writeFile(path.join(fx.home, 'projects', 'demo', 'readme.txt'), 'changed-project\n');
    await fs.writeFile(path.join(fx.home, '.msb', 'bots', 'default', 'state.json'), '{"timezone":"UTC"}\n');
    await restoreLatest({ kind: 'workspace', env: fx.env });
    assert.equal(await fs.readFile(path.join(fx.workspace, 'SOUL.md'), 'utf8'), 'soul-v1\n');
    assert.equal(await fs.readFile(path.join(fx.home, 'projects', 'demo', 'readme.txt'), 'utf8'), 'changed-project\n');
    assert.match(await fs.readFile(path.join(fx.home, '.msb', 'bots', 'default', 'state.json'), 'utf8'), /UTC/);
    const snapshot = path.join(fx.home, 'backups', 'workspace', '2026-11-25T070000Z');
    const manifest = JSON.parse(await fs.readFile(path.join(snapshot, 'manifest.json'), 'utf8'));
    manifest.entries.push({ scope: 'tree', label: 'workspace', rel: '../escape.txt', mode: 0o644 });
    await fs.writeFile(path.join(snapshot, 'manifest.json'), JSON.stringify(manifest));
    await assert.rejects(() => restoreSnapshot(snapshot, { kind: 'workspace', env: fx.env }), /Некорректная копия|другого набора/);
    await assert.rejects(() => restoreSnapshot(snapshot, { kind: 'projects', env: fx.env }), /другого набора/);
    assert.equal(await fs.access(path.join(fx.home, 'escape.txt')).then(() => true, () => false), false);
  } finally { await fx.remove(); }
});

test('local retention keeps the newest copies of one kind', async () => {
  const fx = await fixture();
  try {
    await writeConfig(fx.env, { version: 1, destination: 'local', keep: 2, yandex: {}, gdrive: {} });
    for (let i = 0; i < 3; i += 1) {
      await runBackup({ kind: 'projects', env: fx.env, now: new Date(Date.UTC(2026, 10, 25, 7, 0, i)) });
    }
    const names = (await fs.readdir(path.join(fx.home, 'backups', 'projects'))).sort();
    assert.deepEqual(names, ['2026-11-25T070001Z', '2026-11-25T070002Z']);
  } finally { await fx.remove(); }
});

test('chosen copy restores from local disk and from Yandex', async () => {
  const fx = await fixture();
  const exec = promisify(execFile);
  try {
    const soul = path.join(fx.workspace, 'SOUL.md');
    await runBackup({ kind: 'workspace', env: fx.env, now: new Date('2026-11-25T07:00:00Z') });
    await fs.writeFile(soul, 'soul-v2\n');
    await runBackup({ kind: 'workspace', env: fx.env, now: new Date('2026-11-25T08:00:00Z') });
    await fs.writeFile(soul, 'soul-v3\n');
    const local = await listCopies({ kind: 'workspace', env: fx.env });
    assert.deepEqual(local.items.map(item => `${item.storage}:${item.stamp}`), [
      'local:2026-11-25T080000Z',
      'local:2026-11-25T070000Z',
    ]);
    await restoreCopy({ kind: 'workspace', storage: 'local', stamp: '2026-11-25T070000Z', env: fx.env });
    assert.equal(await fs.readFile(soul, 'utf8'), 'soul-v1\n');

    const archive = path.join(fx.home, 'old.tar.gz');
    await exec('tar', ['-C', path.join(fx.home, 'backups', 'workspace', '2026-11-25T070000Z'), '-czf', archive, '.']);
    const bytes = await fs.readFile(archive);
    await updateConfig(fx.env, cfg => ({ ...cfg, yandex: { token: 'y0_AgAAAAexampleTokenValue123456' } }));
    const fetchImpl = async url => {
      const address = String(url);
      if (address.includes('/resources/download')) return { ok: true, status: 200, json: async () => ({ href: 'https://download.example/file' }) };
      if (address === 'https://download.example/file') return new Response(bytes);
      if (address.includes('/resources?')) {
        return { ok: true, status: 200, json: async () => ({ _embedded: { items: [{ type: 'file', name: '2026-11-25T070000Z.tar.gz' }] } }) };
      }
      return { ok: false, status: 500, json: async () => ({}) };
    };
    const mixed = await listCopies({ kind: 'workspace', env: fx.env, fetch: fetchImpl });
    assert.ok(mixed.items.some(item => item.storage === 'yandex' && item.stamp === '2026-11-25T070000Z'));
    assert.ok(mixed.items.some(item => item.storage === 'local' && item.stamp === '2026-11-25T080000Z'));
    await fs.writeFile(soul, 'soul-cloud\n');
    await restoreCopy({ kind: 'workspace', storage: 'yandex', stamp: '2026-11-25T070000Z', env: fx.env, fetch: fetchImpl });
    assert.equal(await fs.readFile(soul, 'utf8'), 'soul-v1\n');
    assert.equal(await fs.readFile(path.join(fx.home, 'projects', 'demo', 'readme.txt'), 'utf8'), 'project-v1\n');
  } finally { await fx.remove(); }
});

test('restore recreates missing roots at the configured physical workspace and its sibling', async t => {
  const fx = await fixture();
  t.after(() => fx.remove());
  const aliasDir = path.join(fx.home, 'aliases');
  const alias = path.join(aliasDir, 'workspace');
  await fs.mkdir(aliasDir);
  await fs.symlink('../workspace', alias);
  const env = { ...fx.env, MSB_WORKSPACE_DIR: alias };
  for (const kind of ['projects', 'workspace']) await runBackup({ kind, env });

  const projects = path.join(fx.home, 'projects');
  await fs.rename(projects, projects + '.previous');
  await fs.rename(fx.workspace, fx.workspace + '.previous');
  await restoreLatest({ kind: 'projects', env });
  assert.equal(await fs.readFile(path.join(projects, 'demo', 'readme.txt'), 'utf8'), 'project-v1\n');
  await assert.rejects(fs.access(path.join(aliasDir, 'projects')), { code: 'ENOENT' });
  await restoreLatest({ kind: 'workspace', env });
  assert.equal(await fs.readFile(path.join(fx.workspace, 'SOUL.md'), 'utf8'), 'soul-v1\n');
  assert.equal(await fs.readlink(alias), '../workspace');
});
