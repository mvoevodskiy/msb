import { turnTimeoutMs } from '../turn-timeout.mjs';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

/**
 * Запуск CLI: stdout собираем. [Codex](./codex.mjs) также читает стартовую JSONL-запись до закрытия процесса.
 * @param {{forwardStderr?: boolean, onStdoutLine?: (line: string) => void}} opts
 * По умолчанию stderr дублируется в журнал процесса. Для Codex ставь
 * forwardStderr:false, чтобы сырой stderr не попадал в журнал бота.
 * @returns {Promise<{code:number|null, stdout:string, stderr:string}>}
 */
export function runCli(command, args, { cwd, env, input, timeoutMs = turnTimeoutMs(), forwardStderr = true, onStdoutLine } = {}) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        /* ignore */
      }
      // Не reject: адаптерам нужен частичный stdout/stderr после таймаута.
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
        if (!settled) {
          settled = true;
          resolve({ code: null, stdout, stderr, timedOut: true });
        }
      }, 5_000);
    }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    if (onStdoutLine) {
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
      lines.on('line', line => {
        if (!settled) onStdoutLine(line);
      });
    }
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (forwardStderr) process.stderr.write(chunk);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolve({ code, stdout, stderr });
      }
    });

    if (input != null) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    } else {
      child.stdin.end();
    }
  });
}

/** Первый исполняемый `bin` в PATH, кроме нашего shim-каталога. */
export function findBin(bin, env = process.env) {
  const pathEnv = env.PATH || '';
  for (const dir of pathEnv.split(':')) {
    if (!dir) continue;
    const candidate = `${dir.replace(/\/$/, '')}/${bin}`;
    if (candidate.includes('/ext/shim/bin/') || candidate.includes('/providers/shim/bin/')) continue;
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      /* continue */
    }
  }
  return null;
}

/** Проверяет, ведёт ли путь (или его realpath) на бинарник Grok Build CLI (~/.grok/bin/agent и т.п.). */
export function isGrokBinary(candidate) {
  if (!candidate) return false;
  const matchesGrok = (p) => {
    const normalized = String(p).replace(/\\/g, '/');
    if (/(?:^|\/)\.grok(?:\/|$)/i.test(normalized)) return true;
    const base = path.basename(normalized).toLowerCase();
    if (/^(?:grok|gork)(?:$|[-_.])/.test(base)) return true;
    return false;
  };
  if (matchesGrok(candidate)) return true;
  try {
    const real = fs.realpathSync(candidate);
    if (matchesGrok(real)) return true;
  } catch {
    /* ignore */
  }
  return false;
}

/** Ищет бинарник Cursor CLI (cursor-agent / agent) в PATH, исключая Grok Build CLI (~/.grok/bin/agent). */
export function resolveCursorBin(env = process.env) {
  const pathEnv = env.PATH || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const name of ['cursor-agent', 'agent']) {
    for (const dir of dirs) {
      const candidate = path.join(dir, name);
      if (candidate.includes('/ext/shim/bin/') || candidate.includes('/providers/shim/bin/')) continue;
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
      } catch {
        continue;
      }
      if (isGrokBinary(candidate)) continue;
      return candidate;
    }
  }
  return null;
}
