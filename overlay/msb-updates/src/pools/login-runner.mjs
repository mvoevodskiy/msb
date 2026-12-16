// Запуск входа агента под pty во временном HOME (docs/agent-login-on-server.md, шаг 2).
// pty даёт `script -qefc` из util-linux (есть в node:22-bookworm-slim), без node-pty.
// script запускается отдельным сеансом (detached), поэтому SIGKILL всей группе script убивает и CLI
// с его потомками (проверено: потомки CLI в другой группе процессов, но в том же сеансе).
// HOME = <baseDir>/<id>, 0700; окружение чистое: PATH, HOME, LANG, TERM, BROWSER и env из loginFlow.
// Каталог удаляется после того, как вызывающий забрал файлы (handle.cleanup()).

import { spawn, spawnSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { AGENT_AUTH } from './agent-auth.mjs';

export const DEFAULT_LOGIN_BASE = '/run/msb-login';
const MAX_OUTPUT = 256 * 1024;

function shQuote(value) {
  return "'" + String(value).replace(/'/g, `'\\''`) + "'";
}

export function scriptAvailable() {
  const probe = spawnSync('script', ['--version'], { stdio: 'ignore' });
  return !probe.error && probe.status === 0;
}

/** Есть ли исполняемый файл в PATH. */
export async function commandExists(bin, pathEnv = process.env.PATH || '') {
  if (bin.includes('/')) return fsp.access(bin, 1).then(() => true, () => false);
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
    try { await fsp.access(path.join(dir, bin), 1); return true; } catch { /* дальше */ }
  }
  return false;
}

/** Команда входа агента: основная или запасная (cursor-agent → agent). null — CLI нет. */
export async function resolveLoginCommand(agent, pathEnv = process.env.PATH || '') {
  const flow = AGENT_AUTH[agent]?.loginFlow;
  if (!flow) return null;
  for (const cmd of [flow.command, ...(flow.fallback || [])]) {
    if (await commandExists(cmd[0], pathEnv)) return cmd;
  }
  return null;
}

/** Чистое окружение: никаких PORTAL_*, DB, ключей хостера и ключей API агентов. */
export function cleanEnv(home, extra = {}, pathEnv = process.env.PATH || '/usr/local/bin:/usr/bin:/bin') {
  return {
    PATH: pathEnv, HOME: home, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TERM: 'xterm-256color',
    COLUMNS: '200', LINES: '50', BROWSER: 'echo', NO_OPEN_BROWSER: '1', ...extra,
  };
}

function killSession(pid) {
  try { process.kill(-pid, 'SIGKILL'); } catch { /* уже завершился */ }
}

/**
 * Запускает команду входа. sessionId — [A-Za-z0-9_-].
 * Возвращает handle: { home, output(), write(text), kill(reason), exited: Promise<{code, signal, reason}>, cleanup() }.
 * reason: null (сам завершился) | 'timeout' | 'cancelled'.
 */
export async function startLoginRun({
  sessionId, command, flowEnv = {}, baseDir = DEFAULT_LOGIN_BASE, timeoutMs = 15 * 60 * 1000,
  pathEnv, onOutput,
} = {}) {
  if (!/^[A-Za-z0-9_-]{4,80}$/.test(String(sessionId || ''))) throw Object.assign(new Error('bad_session'), { code: 'bad_session' });
  if (!Array.isArray(command) || !command.length) throw Object.assign(new Error('cli_missing'), { code: 'cli_missing', status: 503 });
  await fsp.mkdir(baseDir, { recursive: true, mode: 0o700 });
  const home = path.join(baseDir, sessionId);
  await fsp.mkdir(home, { mode: 0o700 });
  await fsp.chmod(home, 0o700);

  // stty: у pty без терминала размер 0×0 — задаём широкий экран, чтобы ссылки не переносились.
  const shellLine = 'stty cols 200 rows 50 2>/dev/null; exec ' + command.map(shQuote).join(' ');
  const child = spawn('script', ['-qefc', shellLine, '/dev/null'], {
    cwd: home,
    env: cleanEnv(home, flowEnv, pathEnv),
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin.on('error', () => {});

  let output = '';
  let reason = null;
  const append = (chunk) => {
    output += chunk.toString('utf8');
    if (output.length > MAX_OUTPUT) output = output.slice(-MAX_OUTPUT);
    try { onOutput?.(output); } catch { /* разбор не должен ронять процесс */ }
  };
  child.stdout.on('data', append);
  child.stderr.on('data', append);

  const timer = setTimeout(() => {
    reason = 'timeout';
    killSession(child.pid);
  }, timeoutMs);
  timer.unref?.();

  const exited = new Promise((resolve) => {
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: null, signal: null, reason, error: err.code || 'spawn_failed' });
    });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      // На всякий случай добиваем потомков, оставшихся в сеансе.
      killSession(child.pid);
      resolve({ code, signal, reason });
    });
  });

  return {
    home,
    pid: child.pid,
    output: () => output,
    write(text) {
      if (child.exitCode !== null || child.stdin.destroyed) return false;
      child.stdin.write(String(text));
      return true;
    },
    kill(why = 'cancelled') {
      if (child.exitCode === null) {
        reason = why;
        killSession(child.pid);
      }
    },
    exited,
    async cleanup() {
      killSession(child.pid);
      await fsp.rm(home, { recursive: true, force: true });
    },
  };
}

/** Файлы учётных данных агента из временного HOME: [{path, content_b64}]. */
export async function readLoginFiles(agent, home) {
  const out = [];
  for (const rel of AGENT_AUTH[agent].files) {
    try {
      const buf = await fsp.readFile(path.join(home, rel));
      if (buf.length) out.push({ path: rel, content_b64: buf.toString('base64') });
    } catch { /* необязательный файл */ }
  }
  return out;
}

/** Успех: CLI завершился с кодом 0 и обязательный файл учётных данных есть. */
export async function loginSucceeded(agent, home, exit) {
  if (!exit || exit.code !== 0 || exit.reason) return false;
  try {
    const st = await fsp.stat(path.join(home, AGENT_AUTH[agent].required));
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

/** При старте Портала: убрать HOME брошенных сессий (процессы не переживают перезапуск). */
export async function sweepLoginBase(baseDir = DEFAULT_LOGIN_BASE) {
  let names = [];
  try { names = await fsp.readdir(baseDir); } catch { return 0; }
  for (const name of names) await fsp.rm(path.join(baseDir, name), { recursive: true, force: true });
  return names.length;
}
