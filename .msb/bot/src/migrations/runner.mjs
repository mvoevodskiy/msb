/**
 * Versioned migrations for every installation, run at bot startup ([main](../main.mjs))
 * after any code update (bootstrap, update portal, manual copy) and by hand:
 *   node src/migrations/cli.mjs [--dry-run]
 * - ordered numbered migrations ([list](./list.mjs)); scope 'root' (shared msb root and
 *   workspace, applied once per installation) or 'bot' (each bot's own files);
 * - applied state in <root>/migrations-state.json and <bot>/migrations-state.json;
 * - each migration is idempotent; ctx.backup copies a file before it changes into
 *   <root>/backups/migrations/<time>-<bot>/;
 * - one lock per msb root against bot instances starting together (stale locks expire);
 * - a failing migration is logged, recorded and reported to the owner once; the others
 *   and the bot keep running, and it is retried at the next start;
 * - dry run: nothing is written, the plan is returned.
 * Checks: tests/migrations.test.mjs.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { msbRoot, botRoot, botId as currentBotId } from '../paths.mjs';

export const STATE_FILE = 'migrations-state.json';
export const LOCK_FILE = '.migrations.lock';
export const LOCK_TTL_MS = 10 * 60_000;

async function readJson(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return fallback; }
}

async function writeJsonAtomic(file, data) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.' + Date.now();
  await fs.writeFile(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  await fs.rename(tmp, file);
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

export async function acquireLock(root, { now = Date.now(), ttl = LOCK_TTL_MS } = {}) {
  const file = path.join(root, LOCK_FILE);
  await fs.mkdir(root, { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await fs.open(file, 'wx', 0o600);
      await handle.writeFile(JSON.stringify({ pid: process.pid, at: now }));
      await handle.close();
      return async () => { await fs.unlink(file).catch(() => {}); };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const held = await readJson(file, null);
      const stale = !held || now - (Number(held.at) || 0) > ttl || !alive(Number(held.pid));
      if (!stale) return null;
      await fs.unlink(file).catch(() => {});
    }
  }
  return null;
}

function stamp(now) {
  return new Date(now).toISOString().replace(/[:.]/g, '-');
}

export function createContext({ env, dryRun, now, root }) {
  const id = currentBotId(env);
  const backupDir = path.join(root, 'backups', 'migrations', stamp(now) + '-' + id);
  const ctx = {
    env, dryRun, now, root, botId: id, botDir: botRoot(env), backupDir, plan: [], notices: [], backedUp: [],
    async exists(file) { return fs.lstat(file).then(() => true, () => false); },
    async backup(file) {
      if (dryRun || !await ctx.exists(file)) return null;
      const rel = path.isAbsolute(file) ? path.relative('/', file) : file;
      const target = path.join(backupDir, rel);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.cp(file, target, { recursive: true, verbatimSymlinks: true, errorOnExist: false, force: true });
      ctx.backedUp.push(target);
      return target;
    },
    /** Write text with a backup of the previous file; dry run records the plan only. */
    async write(file, text, note = '') {
      ctx.plan.push('write ' + file + (note ? ' — ' + note : ''));
      if (dryRun) return false;
      await ctx.backup(file);
      await fs.mkdir(path.dirname(file), { recursive: true });
      const tmp = file + '.migr-' + process.pid;
      await fs.writeFile(tmp, text, { mode: 0o600 });
      await fs.rename(tmp, file);
      return true;
    },
    async remove(file, note = '') {
      ctx.plan.push('remove ' + file + (note ? ' — ' + note : ''));
      if (dryRun) return false;
      await ctx.backup(file);
      await fs.rm(file, { force: true, recursive: false });
      return true;
    },
    note(text) { ctx.plan.push(text); },
    notify(text) { ctx.notices.push(text); },
  };
  return ctx;
}

/**
 * Apply pending migrations. Returns { locked, applied, failed, skipped, plan, notices }.
 */
export async function runMigrations({ migrations, env = process.env, dryRun = false, now = Date.now(), log = console.error, context = {}, waitMs = 60_000, pollMs = 250 } = {}) {
  const root = msbRoot(env);
  const result = { locked: false, applied: [], failed: [], skipped: [], plan: [], notices: [] };
  // Bots of one install start together: wait for the others' run, so each bot's own migrations still apply now.
  const started = Date.now();
  let release = await acquireLock(root, { now });
  while (!release && Date.now() - started < waitMs) {
    await new Promise(resolve => setTimeout(resolve, pollMs));
    release = await acquireLock(root, { now: now + (Date.now() - started) });
  }
  if (!release) { result.locked = true; return result; }
  try {
    const files = { root: path.join(root, STATE_FILE), bot: path.join(botRoot(env), STATE_FILE) };
    const states = { root: await readJson(files.root, {}), bot: await readJson(files.bot, {}) };
    for (const scope of Object.keys(states)) { states[scope].applied ||= {}; states[scope].failed ||= {}; }
    const ordered = [...migrations].sort((a, b) => a.id.localeCompare(b.id));
    for (const migration of ordered) {
      const scope = migration.scope === 'root' ? 'root' : 'bot';
      const state = states[scope];
      if (state.applied[migration.id]) { result.skipped.push(migration.id); continue; }
      const ctx = Object.assign(createContext({ env, dryRun, now, root }), context);
      try {
        const summary = await migration.run(ctx);
        result.plan.push(...ctx.plan.map(line => migration.id + ': ' + line));
        result.notices.push(...ctx.notices);
        result.applied.push(migration.id);
        if (!dryRun) {
          state.applied[migration.id] = { at: now, ...(summary ? { summary: String(summary).slice(0, 500) } : {}),
            ...(ctx.backedUp.length ? { backup: ctx.backupDir } : {}) };
          delete state.failed[migration.id];
          await writeJsonAtomic(files[scope], state);
        }
      } catch (error) {
        const message = String(error?.message || error).slice(0, 300);
        log('[msb/migrations] ' + migration.id + ' failed: ' + message);
        result.failed.push({ id: migration.id, error: message });
        if (!dryRun) {
          const previous = state.failed[migration.id];
          state.failed[migration.id] = { at: now, error: message, count: (previous?.count || 0) + 1 };
          await writeJsonAtomic(files[scope], state).catch(() => {});
          if (!previous) result.notices.push('⚠️ Обновление данных «' + (migration.title || migration.id) + '» не применилось: ' + message +
            '. Бот работает как раньше; попробую снова при следующем запуске.');
        }
      }
    }
    return result;
  } finally {
    await release();
  }
}
