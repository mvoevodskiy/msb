// Сессии входа агентов на сервере Портала (docs/agent-login-on-server.md, шаг 3).
// Состояния: starting → awaiting_user → (claude: verifying) → success | failed | expired | cancelled.
// Сессии живут в памяти; итог каждой пишется в <data>/pools/auth-login/audit.jsonl: кто, когда, агент,
// метка, слот, исход, длительность — без ссылок, кодов и токенов.
// Успех: cleanFiles → store.add (новый слот) или store.replaceFiles (перелогин, authId); assigned-слот
// после замены заново доставляется на сервер установки существующим deliverAgentAuth.

import fsp from 'node:fs/promises';
import path from 'node:path';
import { AGENT_AUTH, agentOf, cleanFiles } from './agent-auth.mjs';
import { parseLoginOutput, redactLoginOutput } from './login-parse.mjs';
import {
  DEFAULT_LOGIN_BASE, loginSucceeded, readLoginFiles, resolveLoginCommand, startLoginRun, sweepLoginBase,
} from './login-runner.mjs';
import { id, nowIso } from '../util.mjs';

const ACTIVE = new Set(['starting', 'awaiting_user', 'verifying']);
const KEEP_FINISHED_MS = 24 * 60 * 60 * 1000;

function coded(code, status = 400) {
  return Object.assign(new Error(code), { code, status });
}

export function createLoginSessions({
  store,
  dataDir,
  deliver = null,
  baseDir = process.env.MSB_LOGIN_DIR || DEFAULT_LOGIN_BASE,
  hardTimeoutMs = 15 * 60 * 1000,
  parseTimeoutMs = 30 * 1000,
  maxTotal = 3,
  resolveCommand = resolveLoginCommand,
  startRun = startLoginRun,
  now = () => Date.now(),
  log = (line) => console.log(line),
} = {}) {
  const sessions = new Map();
  const auditFile = path.join(dataDir, 'pools', 'auth-login', 'audit.jsonl');
  let queue = Promise.resolve();
  const serial = (task) => {
    const run = queue.then(task, task);
    queue = run.then(() => undefined, () => undefined);
    return run;
  };

  async function audit(row) {
    try {
      await fsp.mkdir(path.dirname(auditFile), { recursive: true, mode: 0o700 });
      await fsp.appendFile(auditFile, JSON.stringify(row) + '\n', { mode: 0o600 });
    } catch (err) {
      log('auth-login audit failed: ' + (err?.code || 'error'));
    }
  }

  function active() {
    return [...sessions.values()].filter((s) => ACTIVE.has(s.state));
  }

  function forget() {
    const cutoff = now() - KEEP_FINISHED_MS;
    for (const s of sessions.values()) {
      if (!ACTIVE.has(s.state) && s.finishedMs && s.finishedMs < cutoff) sessions.delete(s.id);
    }
  }

  function view(s, actor) {
    const mine = !actor || !s.created_by || actor === s.created_by;
    const out = {
      session_id: s.id, state: s.state, agent: s.agent, label: s.label, auth_id: s.auth_id || null,
      target_auth_id: s.target_auth_id || null, created_by: s.created_by, created_at: s.created_at,
      expires_at: s.expires_at, needs_input: s.needs_input, finished_at: s.finished_at || null,
      error: s.error || null, delivery: s.delivery || null, artifacts_hidden: !mine,
    };
    if (mine && ACTIVE.has(s.state)) {
      out.url = s.url || null;
      out.code = s.code || null;
    }
    return out;
  }

  function clearTimers(s) {
    clearTimeout(s.parseTimer);
    clearTimeout(s.softTimer);
  }

  function finish(s, state, error = null) {
    // Один итог на сессию: выход процесса, таймер и отмена могут прийти почти одновременно.
    if (s.finishing) return s.finishing;
    if (!ACTIVE.has(s.state)) return Promise.resolve();
    s.finishing = doFinish(s, state, error);
    return s.finishing;
  }

  async function doFinish(s, state, error = null) {
    clearTimers(s);
    let files = null;
    if (state === 'success') {
      try {
        files = cleanFiles(s.agent, await readLoginFiles(s.agent, s.run.home));
      } catch (err) {
        state = 'failed';
        error = err.code || 'bad_auth_file';
      }
    }
    if (state === 'success') {
      try {
        if (s.target_auth_id) {
          const slot = await store.replaceFiles(s.target_auth_id, files, { label: s.label });
          s.auth_id = slot.id;
          if (slot.status === 'assigned' && slot.installation_id) {
            if (typeof deliver === 'function') {
              const res = await deliver(slot.installation_id, [slot]).catch(() => ({ ok: false, error: 'agent_auth_delivery_failed' }));
              s.delivery = res?.ok ? 'delivered' : (res?.error || 'agent_auth_delivery_failed');
            } else {
              s.delivery = 'delivery_unavailable';
            }
          }
        } else {
          const slot = await store.add({ agent: s.agent, label: s.label, files });
          s.auth_id = slot.id;
        }
      } catch (err) {
        state = 'failed';
        error = err.code || 'store_failed';
      }
    }
    await s.run.cleanup().catch(() => {});
    s.state = state;
    s.error = error;
    s.url = null;
    s.code = null;
    s.finishedMs = now();
    s.finished_at = new Date(s.finishedMs).toISOString();
    const row = {
      at: s.finished_at, event: 'auth_login_' + state, session_id: s.id, agent: s.agent, label: s.label,
      actor: s.created_by, auth_id: s.auth_id || s.target_auth_id || null, relogin: Boolean(s.target_auth_id),
      outcome: state, error, delivery: s.delivery || null, duration_ms: s.finishedMs - s.startedMs,
    };
    await audit(row);
    log('auth-login ' + s.id + ' ' + s.agent + ' ' + state + (error ? ' ' + error : ''));
    if (state === 'success') await s.onSuccess?.();
  }

  function onOutput(s) {
    if (!ACTIVE.has(s.state)) return;
    const parsed = parseLoginOutput(s.agent, s.run.output());
    if (!parsed.complete) return;
    clearTimeout(s.parseTimer);
    s.url = parsed.url;
    s.code = parsed.code;
    if (s.state === 'starting') {
      s.state = 'awaiting_user';
      const ttlMin = parsed.expiresInMin || AGENT_AUTH[s.agent].loginFlow.ttlMin || 10;
      const soft = Math.min(now() + ttlMin * 60 * 1000, s.startedMs + hardTimeoutMs);
      s.expires_at = new Date(soft).toISOString();
      s.softTimer = setTimeout(() => {
        s.run.kill('expired');
        finish(s, 'expired', 'expired').catch(() => {});
      }, Math.max(0, soft - now()));
      s.softTimer.unref?.();
    }
  }

  async function onExit(s, exit) {
    if (!ACTIVE.has(s.state)) return;
    if (s.run && await loginSucceeded(s.agent, s.run.home, exit)) return finish(s, 'success');
    if (exit.reason === 'cancelled' || s.cancelReason) return finish(s, 'cancelled', s.cancelReason || null);
    if (exit.reason === 'timeout' || exit.reason === 'expired') return finish(s, 'expired', exit.reason === 'timeout' ? 'timeout' : 'expired');
    if (exit.code === 127 || exit.error) return finish(s, 'failed', 'cli_missing');
    if (exit.code === 0) return finish(s, 'failed', 'no_credentials');
    return finish(s, 'failed', 'cli_exit_' + (exit.code ?? exit.signal ?? 'unknown'));
  }

  const api = {
    sweep: () => sweepLoginBase(baseDir),

    start(input = {}) {
      return serial(async () => {
        forget();
        const agent = agentOf(input.agent);
        const actor = String(input.actor || '').trim().slice(0, 120) || null;
        const label = String(input.label || '').trim().slice(0, 120) || null;
        const targetId = input.authId || input.auth_id || null;
        if (targetId) {
          const slot = await store.get(targetId).catch(() => null);
          if (!slot) throw coded('not_found', 404);
          if (slot.agent !== agent) throw coded('agent_mismatch', 409);
        }
        const command = await resolveCommand(agent);
        if (!command) throw coded('cli_missing', 503);

        // Новый запуск того же агента тем же человеком отменяет его прежнюю сессию.
        for (const s of active()) {
          if (s.agent === agent && (s.created_by || null) === actor) {
            s.cancelReason = 'replaced';
            s.run.kill('cancelled');
            await s.exited;
          }
        }
        if (active().some((s) => s.agent === agent)) throw coded('login_agent_busy', 409);
        if (active().length >= maxTotal) throw coded('login_limit', 429);

        const sessionId = id('login');
        const s = {
          id: sessionId, agent, label, created_by: actor, target_auth_id: targetId ? String(targetId) : null,
          state: 'starting', url: null, code: null, needs_input: AGENT_AUTH[agent].loginFlow.needsInput === true,
          startedMs: now(), created_at: nowIso(), expires_at: new Date(now() + hardTimeoutMs).toISOString(),
          auth_id: null, onSuccess: input.onSuccess,
        };
        sessions.set(sessionId, s);
        try {
          s.run = await startRun({
            sessionId, command, flowEnv: AGENT_AUTH[agent].loginFlow.env || {}, baseDir, timeoutMs: hardTimeoutMs,
            onOutput: () => onOutput(s),
          });
        } catch (err) {
          sessions.delete(sessionId);
          throw coded(err.code === 'ENOENT' || err.code === 'EACCES' ? 'login_dir_unavailable' : (err.code || 'login_start_failed'), 503);
        }
        s.parseTimer = setTimeout(() => {
          if (s.state !== 'starting') return;
          log('auth-login ' + s.id + ' unparsed_output: ' + JSON.stringify(redactLoginOutput(agent, s.run.output(), 600)));
          s.failReason = 'unparsed_output';
          s.run.kill('cancelled');
        }, parseTimeoutMs);
        s.parseTimer.unref?.();
        s.exited = s.run.exited.then(async (exit) => {
          if (s.failReason === 'unparsed_output' && ACTIVE.has(s.state)) return finish(s, 'failed', 'unparsed_output');
          return onExit(s, exit);
        }).catch(() => finish(s, 'failed', 'runner_error').catch(() => {}));
        await audit({ at: s.created_at, event: 'auth_login_started', session_id: s.id, agent, label, actor, auth_id: s.target_auth_id, relogin: Boolean(s.target_auth_id) });
        return view(s, actor);
      });
    },

    get(sessionId, actor = null) {
      const s = sessions.get(String(sessionId || ''));
      if (!s) throw coded('not_found', 404);
      return view(s, actor ? String(actor) : null);
    },

    list(actor = null) {
      forget();
      return [...sessions.values()].map((s) => {
        const v = view(s, actor);
        if (actor) return v;
        // Без указания, кто спрашивает, список не отдаёт ссылки и коды.
        delete v.url;
        delete v.code;
        return v;
      });
    },

    input(sessionId, code, actor = null) {
      const s = sessions.get(String(sessionId || ''));
      if (!s) throw coded('not_found', 404);
      if (actor && s.created_by && actor !== s.created_by) throw coded('forbidden', 403);
      if (!s.needs_input) throw coded('input_not_needed', 409);
      if (s.state !== 'awaiting_user') throw coded('bad_state', 409);
      const text = String(code || '').trim();
      if (!text || text.length > 2048 || /[\r\n]/.test(text)) throw coded('bad_code');
      if (!s.run.write(text + '\r')) throw coded('bad_state', 409);
      s.state = 'verifying';
      return view(s, actor);
    },

    async cancel(sessionId, actor = null) {
      const s = sessions.get(String(sessionId || ''));
      if (!s) throw coded('not_found', 404);
      // Отменить может только тот, кто начал вход (как input); без actor — служебный вызов.
      if (actor && s.created_by && actor !== s.created_by) throw coded('forbidden', 403);
      if (ACTIVE.has(s.state)) {
        s.cancelReason = 'cancelled';
        s.run.kill('cancelled');
        await s.exited;
      }
      return view(s, actor);
    },

    async shutdown() {
      for (const s of active()) {
        s.cancelReason = 'shutdown';
        s.run.kill('cancelled');
        await s.exited;
      }
    },
  };
  return api;
}
