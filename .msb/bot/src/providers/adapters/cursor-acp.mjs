/**
 * Cursor ACP turn with mid-turn «Учесть сейчас».
 * Cursor agent has no `turn/steer`; a second `session/prompt` cancels the
 * in-flight turn and starts the correction (send-now). Ack is optimistic on
 * successful write so Telegram steer stays non-blocking like Codex.
 * Ordinary non-steer turns keep [cursor.mjs](./cursor.mjs) `-p` path.
 * A pinned topic must resolve its own ID before session/prompt.
 * RPC framing → [acp-rpc](./acp-rpc.mjs).
 */
import { turnTimeoutMs } from '../turn-timeout.mjs';
import { spawn } from 'node:child_process';
import { isCursorSessionId } from './cursor.mjs';
import { createTurnText, isAcpToolUpdate } from './turn-text.mjs';
import { acpMcpServers, requestAcpSession } from './acp-mcp.mjs';
import { createAcpRpc, acpTextPrompt, allowOncePermission } from './acp-rpc.mjs';

export async function runCursorAcpTurn({
  bin, cwd, childEnv, model, resumeId, prompt, onSteerReady, signal, requireSameSession = false, timeoutMs = turnTimeoutMs(),
}) {
  const parsedOut = {
    text: '', sessionId: requireSameSession ? null : resumeId || null,
    usage: null, turnCompleted: false, turnFailed: null,
  };
  let child;
  let rpc;
  let ready = false;
  let terminal = false;
  let sessionId = resumeId || null;
  let steeredPrompt = null;
  let finishTimer;
  let terminalResolve;
  const done = new Promise((resolve) => { terminalResolve = resolve; });
  const turnText = createTurnText();
  // session/load replays the whole transcript as session/update; only the
  // chunks after the active session/prompt belong in the Telegram reply.
  let collectText = false;

  const beginTurnText = () => {
    turnText.reset();
    collectText = true;
  };

  const invalidate = () => {
    if (!ready) return;
    ready = false;
    try { onSteerReady?.(null); } catch { /* */ }
  };

  const finish = (failed = null) => {
    if (terminal) return;
    terminal = true;
    collectText = false;
    invalidate();
    // Interim narration between tool calls is not the answer.
    parsedOut.text = turnText.final();
    if (failed) parsedOut.turnFailed = failed;
    else parsedOut.turnCompleted = true;
    terminalResolve();
  };

  const onAbort = () => finish('Cursor stopped');

  try {
    signal?.throwIfAborted();
    // --trust: the cwd follows the topic's project and changes on every project
    // switch; without it Cursor ACP rejects session/new|load with «Workspace Trust
    // Required» for any folder never opened interactively. Same as cursor.mjs -p.
    const args = ['acp', '--trust'];
    child = spawn(bin, args, { cwd, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderrTail = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => { stderrTail = (stderrTail + d).slice(-8192); });

    rpc = createAcpRpc(child, {
      timeoutMs,
      onNotification(msg) {
        if (msg.method !== 'session/update') return;
        const update = msg.params?.update;
        if (!collectText) return;
        if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.text) {
          turnText.text(update.content.text);
        } else if (isAcpToolUpdate(update)) turnText.tool();
      },
      onServerRequest(msg, respond) {
        if (msg.method === 'session/request_permission') allowOncePermission(respond);
        else if (msg.method?.startsWith('cursor/')) {
          // Blocking Cursor extensions: skip / cancel so the turn can continue.
          respond({ outcome: { outcome: 'cancelled' } });
        } else {
          respond({});
        }
      },
    });

    signal?.addEventListener('abort', onAbort, { once: true });
    finishTimer = setTimeout(() => finish('Cursor timeout'), timeoutMs);

    const init = await rpc.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'msb_cursor', version: '1' },
    });
    await rpc.request('authenticate', { methodId: 'cursor_login' });

    const mcpServers = await acpMcpServers('cursor',init,childEnv);
    if (resumeId && isCursorSessionId(resumeId)) {
      try {
        const loaded = await requestAcpSession(rpc,'session/load', { sessionId: resumeId, cwd, mcpServers });
        sessionId = loaded?.sessionId || resumeId;
      } catch {
        if (requireSameSession) throw Error('Не удалось продолжить сессию темы Cursor.');
        const created = await requestAcpSession(rpc,'session/new', { cwd, mcpServers });
        sessionId = created?.sessionId;
      }
    } else {
      const created = await requestAcpSession(rpc,'session/new', { cwd, mcpServers });
      sessionId = created?.sessionId;
    }
    if (!isCursorSessionId(sessionId)) throw Error('Cursor session ID missing');
    if (requireSameSession && resumeId && sessionId.trim().toLowerCase() !== resumeId.toLowerCase()) {
      throw Error('Cursor вернул другую сессию. Исходная беседа сохранена.');
    }
    parsedOut.sessionId = sessionId;

    const promptParams = {
      sessionId,
      prompt: acpTextPrompt(prompt),
      ...(model ? { _meta: { model } } : {}),
    };
    // Some Cursor builds accept model via session/prompt params.model — keep both soft.
    if (model) promptParams.model = model;

    beginTurnText();
    const activePrompt = rpc.notifyRequest('session/prompt', promptParams);

    if (!terminal) {
      ready = true;
      const handle = {
        threadId: sessionId,
        turnId: String(activePrompt.id),
        invalidate,
        async steer(text) {
          if (!ready || terminal || rpc.closed) return { status: 'rejected' };
          if (typeof text !== 'string' || !text.trim() || text.length > 1_000_000) {
            return { status: 'rejected' };
          }
          try {
            // Send-now: second prompt cancels the in-flight turn (Cursor ACP v1).
            beginTurnText();
            steeredPrompt = rpc.notifyRequest('session/prompt', {
              sessionId,
              prompt: acpTextPrompt(text),
            });
            handle.turnId = String(steeredPrompt.id);
            return { status: 'accepted' };
          } catch {
            return { status: 'unknown' };
          }
        },
      };
      try { onSteerReady?.(handle); } catch { invalidate(); }
    }

    // Wait until the latest prompt finishes (original or steered).
    const waitPrompt = async (request) => {
      try {
        return await request.result;
      } catch (error) {
        if (error?.timeout) return finish('Cursor timeout');
        if (error?.closed || signal?.aborted) return finish(signal?.aborted ? 'Cursor stopped' : 'Cursor connection lost');
        return finish(error?.message || 'Cursor ACP request failed');
      }
    };

    let result = await waitPrompt(activePrompt);
    if (terminal) { /* finished via timeout/abort */ }
    else if (steeredPrompt) {
      // Original cancelled; steer already reset text via beginTurnText().
      result = await waitPrompt(steeredPrompt);
      if (!terminal) {
        if (result?.stopReason === 'end_turn' || result?.stopReason === 'cancelled') {
          // cancelled here would mean a further replacement; treat end_turn as success.
          finish(result?.stopReason === 'end_turn' ? null : 'Cursor turn cancelled');
        } else {
          finish(result?.stopReason ? `Cursor ${result.stopReason}` : null);
        }
      }
    } else if (result?.stopReason === 'end_turn') {
      finish(null);
    } else if (result?.stopReason === 'cancelled') {
      // Steered after response arrived; wait if steer id set concurrently.
      if (steeredPrompt) {
        result = await waitPrompt(steeredPrompt);
        if (!terminal) finish(result?.stopReason === 'end_turn' ? null : (result?.stopReason || 'Cursor turn cancelled'));
      } else {
        finish('Cursor turn cancelled');
      }
    } else {
      finish(result?.stopReason ? `Cursor ${result.stopReason}` : null);
    }
  } catch (error) {
    finish(signal?.aborted ? 'Cursor stopped' : (error?.message || 'Cursor ACP failed'));
  } finally {
    signal?.removeEventListener('abort', onAbort);
    clearTimeout(finishTimer);
    invalidate();
    rpc?.close();
    if (child && child.exitCode == null && child.signalCode == null) {
      try { child.kill('SIGTERM'); } catch { /* */ }
      await new Promise((r) => {
        const t = setTimeout(r, 3000);
        child.once('close', () => { clearTimeout(t); r(); });
      });
      if (child.exitCode == null && child.signalCode == null) {
        try { child.kill('SIGKILL'); } catch { /* */ }
      }
    }
  }

  return {
    res: { code: parsedOut.turnCompleted ? 0 : 1 },
    parsedOut,
  };
}
