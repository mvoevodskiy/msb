/** Versioned migrations: order, idempotency, backups, dry run, lock, failure isolation, concrete steps. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { acquireLock, runMigrations, STATE_FILE } from '../src/migrations/runner.mjs';
import { MIGRATIONS, SEED_SOUL } from '../src/migrations/list.mjs';
import { STOCK_SOULS } from '../src/agent/bootstrap-workspace.mjs';
import { equivalentModel } from '../src/providers/model-select.mjs';

async function install(t, { soul = 'owner soul', active = 'cursor', models = {} } = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'msb-migr-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const ws = path.join(home, 'workspace');
  const env = { HOME: home, MSB_BOT_ID: 'default', MSB_WORKSPACE_DIR: ws };
  const bot = path.join(home, '.msb/bots/default');
  await fs.mkdir(bot, { recursive: true });
  await fs.writeFile(path.join(bot, '.env'), 'BOT_TOKEN=x\n');
  await fs.writeFile(path.join(bot, 'state.json'), JSON.stringify({ ccModel: 'opus', ccEffort: 'high' }));
  await fs.writeFile(path.join(bot, 'ext-providers.json'), JSON.stringify({ version: 1, active, disabled: [], models, efforts: {} }));
  await fs.mkdir(path.join(ws, 'memory'), { recursive: true });
  await fs.writeFile(path.join(ws, 'SOUL.md'), soul);
  await fs.writeFile(path.join(ws, 'MEMORY.md'), '# Память\n');
  await fs.writeFile(path.join(ws, 'CLAUDE.md'), 'rules');
  return { home, env, bot, ws };
}
const cursorList = async () => ['auto', 'composer-2', 'claude-opus-4-6', 'claude-opus-4-8', 'claude-opus-4-8-high', 'claude-opus-4-8-fast', 'claude-sonnet-4-6'];
const read = async file => JSON.parse(await fs.readFile(file, 'utf8'));

test('equivalent model: newest Opus of the list with the kept effort', async () => {
  const list = await cursorList();
  assert.equal(equivalentModel(list, 'opus', 'high'), 'claude-opus-4-8-high');
  assert.equal(equivalentModel(list, 'opus', 'xhigh'), 'claude-opus-4-8-high', 'falls back to high');
  assert.equal(equivalentModel(['grok-4'], 'opus', 'high'), null);
});

test('all migrations apply once; a re-run is a no-op; owner files are kept', async t => {
  const f = await install(t);
  const projects = path.join(path.dirname(f.ws), 'projects');
  await fs.mkdir(projects, { recursive: true });
  await fs.symlink(path.join(f.ws, 'CLAUDE.md'), path.join(projects, 'CLAUDE.md'));
  const first = await runMigrations({ migrations: MIGRATIONS, env: f.env, context: { listModels: cursorList } });
  assert.deepEqual(first.failed, []);
  assert.equal(first.applied.length, MIGRATIONS.length);
  const store = await read(path.join(f.bot, 'ext-providers.json'));
  assert.equal(store.models.cursor, 'claude-opus-4-8-high');
  assert.ok(first.notices.some(n => /claude-opus-4-8-high/.test(n)), 'owner is told about the explicit model');
  assert.ok(first.notices.some(n => /ROLE\.md/.test(n)), 'owner is asked to describe the role');
  assert.equal((await read(path.join(f.bot, 'state.json'))).commitPolicy, 'on-request');
  assert.deepEqual(await read(path.join(f.home, '.msb/delegations/settings.json')), { mode: 'ask', bots: {} });
  assert.equal(await fs.readFile(path.join(f.ws, 'SOUL.md'), 'utf8'), 'owner soul', 'an edited SOUL is never replaced');
  await assert.rejects(fs.lstat(path.join(projects, 'CLAUDE.md')));
  assert.ok(await fs.stat(path.join(f.bot, 'context-ledger.json')));
  assert.ok(await fs.stat(path.join(f.bot, 'ROLE.md')));
  const applied = await read(path.join(f.bot, STATE_FILE));
  assert.ok(applied.applied['0004-explicit-model'].backup, 'the provider store was backed up');
  const backup = path.join(applied.applied['0004-explicit-model'].backup, path.relative('/', path.join(f.bot, 'ext-providers.json')));
  assert.equal((await read(backup)).models.cursor, undefined);
  const again = await runMigrations({ migrations: MIGRATIONS, env: f.env, context: { listModels: cursorList } });
  assert.deepEqual([again.applied, again.notices, again.skipped.length], [[], [], MIGRATIONS.length]);
});

test('a valid explicit model is kept; no listing → the owner is asked, nothing guessed', async t => {
  const kept = await install(t, { models: { cursor: 'composer-2' } });
  await runMigrations({ migrations: MIGRATIONS, env: kept.env, context: { listModels: cursorList } });
  assert.equal((await read(path.join(kept.bot, 'ext-providers.json'))).models.cursor, 'composer-2');
  const blind = await install(t);
  const out = await runMigrations({ migrations: MIGRATIONS, env: blind.env, context: { listModels: async () => null } });
  assert.equal((await read(path.join(blind.bot, 'ext-providers.json'))).models.cursor, undefined);
  assert.ok(out.notices.some(n => /Выбери модель/.test(n)));
});

test('dry run writes nothing and returns the plan', async t => {
  const f = await install(t);
  const out = await runMigrations({ migrations: MIGRATIONS, env: f.env, dryRun: true, context: { listModels: cursorList } });
  assert.ok(out.plan.some(line => /cursor model/.test(line)));
  assert.equal((await read(path.join(f.bot, 'ext-providers.json'))).models.cursor, undefined);
  await assert.rejects(fs.stat(path.join(f.bot, STATE_FILE)));
  await assert.rejects(fs.stat(path.join(f.bot, 'ROLE.md')));
});

test('a failing migration is isolated, reported once and retried next start', async t => {
  const f = await install(t);
  let calls = 0;
  const broken = { id: '0000-broken', scope: 'bot', title: 'сломанная', async run() { calls++; throw new Error('boom'); } };
  const ok = { id: '0001-ok', scope: 'bot', async run(ctx) { await ctx.write(path.join(f.bot, 'x.txt'), '1'); } };
  const logs = [];
  const first = await runMigrations({ migrations: [ok, broken], env: f.env, log: line => logs.push(line) });
  assert.deepEqual(first.applied, ['0001-ok']);
  assert.equal(first.failed[0].id, '0000-broken');
  assert.equal(first.notices.length, 1);
  assert.match(logs[0], /boom/);
  const second = await runMigrations({ migrations: [ok, broken], env: f.env, log: () => {} });
  assert.equal(calls, 2, 'retried');
  assert.deepEqual(second.notices, [], 'reported once');
  assert.equal((await read(path.join(f.bot, STATE_FILE))).failed['0000-broken'].count, 2);
});

test('a live lock blocks a second instance; a stale lock is taken over', async t => {
  const f = await install(t);
  const root = path.join(f.home, '.msb');
  const release = await acquireLock(root);
  assert.equal((await runMigrations({ migrations: MIGRATIONS, env: f.env })).locked, true);
  await release();
  await fs.writeFile(path.join(root, '.migrations.lock'), JSON.stringify({ pid: 999999, at: 0 }));
  assert.equal((await runMigrations({ migrations: [], env: f.env })).locked, false);
});

test('stock SOUL fingerprints: the shipped seed is the current stock version', async t => {
  const seed = await fs.readFile(SEED_SOUL, 'utf8');
  assert.equal(createHash('sha256').update(seed).digest('hex'), STOCK_SOULS.at(-1).sha256);
  assert.equal(seed, await fs.readFile(new URL('../../../bootstrap/workspace-seed/SOUL.md', import.meta.url), 'utf8'));
  const f = await install(t, { soul: seed });
  await runMigrations({ migrations: MIGRATIONS, env: f.env, context: { listModels: cursorList } });
  assert.equal(await fs.readFile(path.join(f.ws, 'SOUL.md'), 'utf8'), seed);
});

test('bots of one install starting together each apply their own migrations', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'msb-mig-par-'));
  const seen = [];
  const migrations = [
    { id: '0001-root', scope: 'root', async run() { seen.push('root'); await new Promise(r => setTimeout(r, 200)); return 'ok'; } },
    { id: '0002-bot', scope: 'bot', async run(ctx) { seen.push(ctx.botId); return 'ok'; } },
  ];
  const run = id => runMigrations({ migrations, env: { HOME: home, MSB_BOT_ID: id }, log: () => {}, pollMs: 20, waitMs: 5000 });
  const [a, b] = await Promise.all([run('one'), run('two')]);
  assert.equal(a.locked, false);
  assert.equal(b.locked, false);
  assert.deepEqual(seen.filter(x => x === 'root').length, 1);
  assert.ok(seen.includes('one') && seen.includes('two'));
  const late = await runMigrations({ migrations, env: { HOME: home, MSB_BOT_ID: 'one' }, log: () => {} });
  assert.deepEqual(late.applied, []);
});

test('0004 keeps a saved Claude-named id the agent lists', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'msb-mig-keep-'));
  const env = { HOME: home, MSB_BOT_ID: 'default' };
  const bot = path.join(home, '.msb/bots/default');
  await fs.mkdir(bot, { recursive: true });
  await fs.writeFile(path.join(bot, 'ext-providers.json'), JSON.stringify({ version: 1, active: 'cursor', models: { cursor: 'claude-opus-5-5-xhigh' } }));
  const m = MIGRATIONS.find(x => x.id === '0004-explicit-model');
  const out = await runMigrations({ migrations: [m], env, log: () => {}, context: { listModels: async () => ['claude-opus-5-5-high', 'claude-opus-5-5-xhigh'] } });
  assert.deepEqual(out.notices, []);
  const store = JSON.parse(await fs.readFile(path.join(bot, 'ext-providers.json'), 'utf8'));
  assert.equal(store.models.cursor, 'claude-opus-5-5-xhigh');
});
