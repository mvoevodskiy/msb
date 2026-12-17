/**
 * Native Cursor CLI login (browser URL, без API-ключа в Telegram).
 * CLI: `NO_OPEN_BROWSER=1 agent login`; статус — `agent status`.
 * Credentials: ~/.config/cursor/auth.json (токены не читаем в ответы).
 * Вызывающий: [native-login](./integration/native-login.mjs).
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resolveCursorBin } from './adapters/run-cli.mjs';
import { enrichPath } from './ensure-cli.mjs';
import { extractDeviceLoginInfo } from './device-login-parse.mjs';

function cursorBin(env) {
  return resolveCursorBin(env);
}

function sleepAbortable(ms, signal) {
  if (!signal) return new Promise((r) => setTimeout(r, ms));
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function authJsonPath(home = os.homedir()) {
  return path.join(home, '.config', 'cursor', 'auth.json');
}

function cliConfigPath(home = os.homedir()) {
  return path.join(home, '.cursor', 'cli-config.json');
}

/** Presence-only: есть access/refresh token, значения наружу не отдаём. */
export async function hasNativeCursorAuth(home = os.homedir()) {
  try {
    const raw = await fs.readFile(authJsonPath(home), 'utf8');
    const data = JSON.parse(raw);
    return Boolean(
      data && typeof data === 'object'
      && (typeof data.accessToken === 'string' && data.accessToken.trim()
        || typeof data.refreshToken === 'string' && data.refreshToken.trim()),
    );
  } catch {
    return false;
  }
}

/**
 * Сброс локального входа перед повторной авторизацией.
 * Сначала `agent logout`, затем удаление auth.json; значения токенов не читаем в ответы.
 */
export async function clearNativeCursorAuth(env = process.env, home = env.HOME || os.homedir()) {
  const childEnv = { ...env, HOME: home, PATH: enrichPath(env, home) };
  const bin = cursorBin(childEnv);
  if (bin) {
    await new Promise((resolve) => {
      const child = spawn(bin, ['logout'], {
        env: childEnv,
        stdio: ['ignore', 'ignore', 'ignore'],
      });
      const timer = setTimeout(() => {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
        resolve();
      }, 15_000);
      child.on('error', () => { clearTimeout(timer); resolve(); });
      child.on('close', () => { clearTimeout(timer); resolve(); });
    });
  }
  await fs.rm(authJsonPath(home), { force: true }).catch(() => {});
  // cli-config может держать authInfo после logout — убираем только этот ключ.
  try {
    const file = cliConfigPath(home);
    const raw = await fs.readFile(file, 'utf8');
    const data = JSON.parse(raw);
    if (data && typeof data === 'object' && 'authInfo' in data) {
      delete data.authInfo;
      await fs.writeFile(file, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    }
  } catch {
    /* нет файла / битый JSON — достаточно удаления auth.json */
  }
  return { ok: !(await hasNativeCursorAuth(home)) };
}

export async function cursorLoginStatus(env = process.env, home = env.HOME || os.homedir()) {
  const childEnv = { ...env, HOME: home, PATH: enrichPath(env, home) };
  const bin = cursorBin(childEnv);
  if (!bin) return { ok: false, error: 'Cursor CLI ещё не установлен' };
  const res = await new Promise((resolve) => {
    const child = spawn(bin, ['status'], {
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => child.kill('SIGTERM'), 12_000);
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { out += c; });
    child.on('error', (err) => { clearTimeout(timer); resolve({ code: 1, out: err.message }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? 1, out }); });
  });
  const text = (res.out || '').trim();
  const loggedIn = /logged in/i.test(text) && !/not logged/i.test(text);
  if (res.code === 0 && loggedIn) {
    return { ok: true, mode: 'cli-status', detail: text.slice(0, 120) };
  }
  // Не считать «ок» только по наличию auth.json — протухший файл блокировал повторный вход.
  return { ok: false, error: text.slice(0, 200) || 'Cursor не авторизован' };
}

/**
 * Headless browser login: печатает URL, браузер на сервере не открывает.
 */
export function startCursorBrowserLogin(env = process.env, home = env.HOME || os.homedir()) {
  const childEnv = {
    ...env,
    HOME: home,
    PATH: enrichPath(env, home),
    NO_OPEN_BROWSER: '1',
    BROWSER: 'echo',
  };
  const bin = cursorBin(childEnv);
  if (!bin) {
    return {
      ok: false,
      error: 'Cursor CLI ещё не установлен',
      promise: Promise.resolve({ ok: false, error: 'Cursor CLI ещё не установлен' }),
    };
  }

  let stdout = '';
  let stderr = '';
  const child = spawn(bin, ['login'], {
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (c) => { stdout += c; });
  child.stderr.on('data', (c) => { stderr += c; });

  const extract = () => extractDeviceLoginInfo(stdout, stderr);

  const promise = new Promise((resolve) => {
    child.on('error', (err) => resolve({ ok: false, error: err.message, ...extract() }));
    child.on('close', async (code) => {
      const info = extract();
      if (code === 0 && (await hasNativeCursorAuth(home) || (await cursorLoginStatus(childEnv, home)).ok)) {
        resolve({ ok: true, mode: 'browser-login', ...info });
        return;
      }
      resolve({
        ok: false,
        error: (info.text || `agent login exited ${code}`).slice(-400),
        ...info,
      });
    });
  });

  return { ok: true, child, extract, promise };
}

export async function waitCursorNativeAuth({
  env = process.env,
  home = env.HOME || os.homedir(),
  timeoutMs = 300_000,
  pollMs = 2_000,
  signal,
} = {}) {
  const loginEnv = { ...env, HOME: home };
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (signal?.aborted) return { ok: false, aborted: true, error: 'вход отменён' };
    const status = await cursorLoginStatus(loginEnv, home);
    if (signal?.aborted) return { ok: false, aborted: true, error: 'вход отменён' };
    if (status.ok) return status;
    await sleepAbortable(pollMs, signal);
  }
  return { ok: false, error: 'таймаут ожидания входа Cursor' };
}
