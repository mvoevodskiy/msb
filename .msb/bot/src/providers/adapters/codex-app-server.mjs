/** Codex app-server transport owns native child cleanup on completion or stop.
 * [Adapter](./codex.mjs), [shim signals](../shim/run-turn.mjs), [protocol tests](../tests/codex-app-server.test.mjs).
 * [Group stop regression](../../../../../.msb/bot/tests/codex-steer-stop.test.mjs).
 * Caller owns the process group and session persistence. An unanswered RPC may already have been accepted.
 * A native goal can span several turns in one request. The idle timer follows
 * progress from the acknowledged thread and its current turn.
 */
import { turnTimeoutMs } from '../turn-timeout.mjs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { codexHttpProviderOverrides } from '../codex-transport.mjs';
import { isValidCodexThreadId } from '../codex-native.mjs';
import { isCodexStreamCutMessage } from './codex-stream-cut.mjs';

const input = text => [{ type: 'text', text, text_elements: [] }];
const goalStatuses = new Set(['active', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete']);
const turnProgressNotifications = new Set([
  'item/started',
  'item/completed',
  'item/agentMessage/delta',
  'item/reasoning/summaryTextDelta',
  'item/reasoning/textDelta',
  'item/commandExecution/outputDelta',
  'item/mcpToolCall/progress',
  'thread/tokenUsage/updated',
]);
const usageFields = { inputTokens: 'input_tokens', cachedInputTokens: 'cached_input_tokens', cacheWriteInputTokens: 'cache_write_input_tokens', outputTokens: 'output_tokens', reasoningOutputTokens: 'reasoning_output_tokens' };
const normalizeUsage = value => {
  if (!value || Object.keys(usageFields).some(key => !Number.isFinite(value[key]) || value[key] < 0)) return null;
  return Object.fromEntries(Object.entries(usageFields).map(([from, to]) => [to, value[from]]));
};

export async function runCodexAppServerTurn({ bin, cwd, childEnv, model, effort, resumeId, prompt,
  mcpArgs = [], forceHttp, httpProviderId, onThreadStarted, onSteerReady, signal, timeoutMs = turnTimeoutMs() }) {
  const parsedOut = { text: '', assistantText: '', lastAssistantText: '', threadId: null,
    usage: null, turnCompleted: false, turnFailed: null, streamCut: false };
  let child, closed = false, terminal = false, threadId, turnId, steerHandle, serverFailure = false, stderrTail = '';
  let nextId = 1, terminalResolve, idleTimer, lastUsage, timedOut = false;
  let buffered = [], goalStatus, followedGoal = false, waitingForGoalTurn = false;
  let lastGoalCheckpoint = '';
  const pending = new Map(), messages = new Map(), seenTurns = new Set();
  const done = new Promise(resolve => { terminalResolve = resolve; });
  const invalidate = (handle = steerHandle) => {
    if (!handle || steerHandle !== handle) return;
    steerHandle = null;
    try { onSteerReady?.(null); } catch {}
  };
  const captureOutput = (fallbackText = '') => {
    const texts = [...messages.values()].filter(text => text.trim());
    if (!texts.length && fallbackText) texts.push(fallbackText);
    parsedOut.text = texts.at(-1) || '';
    parsedOut.lastAssistantText = parsedOut.text;
    parsedOut.assistantText = texts.join('\n\n');
  };
  const finish = () => {
    terminal = true;
    invalidate();
    terminalResolve();
  };
  const finishCompleted = () => {
    parsedOut.turnCompleted = true;
    if (lastUsage) parsedOut.usage = lastUsage;
    if (followedGoal) parsedOut.goalStatus = goalStatus;
    finish();
  };
  const fail = (reason, streamCut = false) => {
    if (terminal) return;
    parsedOut.turnFailed = reason;
    parsedOut.streamCut = streamCut;
    captureOutput(timedOut ? lastGoalCheckpoint : '');
    finish();
    failPending();
  };
  const failPending = () => { for (const p of pending.values()) { clearTimeout(p.timer); p.reject(Error('RPC outcome unknown')); } pending.clear(); };
  const onAbort = () => fail('Codex stopped');
  const send = msg => { if (closed || signal?.aborted || !child?.stdin.writable) throw Error('connection closed'); child.stdin.write(JSON.stringify(msg) + '\n'); };
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(Error('RPC outcome unknown')); }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    try { send({ id, method, params }); } catch { clearTimeout(timer); pending.delete(id); reject(Error('RPC outcome unknown')); }
  });
  const publishSteer = () => {
    if (!onSteerReady) return;
    const currentTurnId = turnId;
    const handle = {
      threadId,
      turnId: currentTurnId,
      invalidate: () => invalidate(handle),
      async steer(text) {
        if (steerHandle !== handle || terminal) return { status: 'rejected' };
        try {
          const result = await request('turn/steer', { threadId, expectedTurnId: currentTurnId, input: input(text) });
          return { status: result?.turnId === currentTurnId ? 'accepted' : 'unknown' };
        } catch { return { status: 'unknown' }; }
      },
    };
    steerHandle = handle;
    try { onSteerReady(handle); } catch { invalidate(handle); }
  };
  const beginNativeTurn = id => {
    turnId = id;
    seenTurns.add(id);
    messages.clear();
    lastUsage = null;
    waitingForGoalTurn = false;
    idleTimer.refresh();
  };
  const observeGoalStatus = status => {
    goalStatus = status;
    if (status === 'active') followedGoal = true;
    if (waitingForGoalTurn && status !== 'active') finishCompleted();
  };
  const observe = ({ method, params: p }) => {
    if (terminal || !p || p.threadId !== threadId) return;
    if (method === 'thread/goal/updated') {
      if (p.goal?.threadId === threadId && goalStatuses.has(p.goal.status)) observeGoalStatus(p.goal.status);
      return;
    }
    if (method === 'thread/goal/cleared') {
      observeGoalStatus('cleared');
      return;
    }
    if (waitingForGoalTurn) {
      const next = p.turn;
      if (method === 'turn/started' && next?.status === 'inProgress' &&
          typeof next.id === 'string' && next.id && !seenTurns.has(next.id)) {
        beginNativeTurn(next.id);
        if (!buffered) publishSteer();
      }
      return;
    }
    const sameTurn = p.turnId === turnId;
    if (sameTurn && turnProgressNotifications.has(method)) idleTimer.refresh();
    if (method === 'item/completed' && sameTurn && p.item?.type === 'agentMessage' && typeof p.item.text === 'string') {
      messages.set(p.item.id, p.item.text);
    }
    if (method === 'thread/tokenUsage/updated' && sameTurn) {
      const total = normalizeUsage(p.tokenUsage?.total);
      if (total) lastUsage = total;
    }
    if (method === 'turn/completed' && p.turn?.id === turnId) {
      const items = Array.isArray(p.turn.items) ? p.turn.items : [];
      for (const item of items) if (item.type === 'agentMessage' && typeof item.text === 'string') messages.set(item.id, item.text);
      if (p.turn.status !== 'completed' || serverFailure) {
        fail(p.turn.error?.message || (serverFailure ? 'Server request unsupported' : `Turn ${p.turn.status || 'failed'}`));
        return;
      }
      captureOutput();
      if (goalStatus === 'active') {
        if (parsedOut.lastAssistantText) lastGoalCheckpoint = parsedOut.lastAssistantText;
        // Native goal continuation is announced by turn/started on this thread.
        // Keep the watchdog running while waiting for the server to start it.
        waitingForGoalTurn = true;
        idleTimer.refresh();
        invalidate();
      } else finishCompleted();
    }
  };
  try {
    signal?.throwIfAborted();
    const args = [...codexHttpProviderOverrides(forceHttp, httpProviderId), ...mcpArgs, 'app-server'];
    child = spawn(bin, args, { cwd, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', data => { stderrTail = (stderrTail + data).slice(-8192); });
    child.stdin.on('error', () => { failPending(); fail('Codex connection lost', isCodexStreamCutMessage(stderrTail)); });
    child.on('error', () => { failPending(); fail('Codex process failed'); });
    child.on('close', () => { closed = true; failPending(); fail('Codex process exited unexpectedly', isCodexStreamCutMessage(stderrTail)); });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', line => {
      if (signal?.aborted) return;
      let msg; try { msg = JSON.parse(line); } catch { return; }
      if (msg.method && msg.id !== undefined) {
        serverFailure = true;
        try { send({ id: msg.id, error: { code: -32601, message: 'Unsupported server request' } }); } catch {}
        fail('Codex server request unsupported'); return;
      }
      if (msg.method) { if (buffered) buffered.push(msg); else observe(msg); return; }
      const p = pending.get(msg.id); if (!p) return;
      pending.delete(msg.id); clearTimeout(p.timer);
      if (msg.error) p.reject(Object.assign(Error('RPC error'), { rejected: true })); else p.resolve(msg.result);
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    idleTimer = setTimeout(() => {
      if (terminal) return;
      timedOut = true;
      fail('Codex timeout');
    }, timeoutMs);
    await request('initialize', { clientInfo: { name: 'msb_codex', version: '1' } });
    send({ method: 'initialized' });
    const config = { cwd, sandbox: 'danger-full-access', approvalPolicy: 'never', ...(model ? { model } : {}) };
    let opened;
    try { opened = await request(resumeId ? 'thread/resume' : 'thread/start', resumeId ? { ...config, threadId: resumeId } : config); }
    catch (error) { if (resumeId && error?.rejected) parsedOut.resumeRejected = true; throw error; }
    threadId = opened?.thread?.id;
    if (!isValidCodexThreadId(threadId) || (resumeId && threadId !== resumeId)) throw Error('Codex thread mismatch');
    parsedOut.threadId = threadId;
    if (!resumeId) onThreadStarted?.(threadId);
    const started = await request('turn/start', { threadId, input: input(prompt), ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
    const firstTurnId = started?.turn?.id;
    if (typeof firstTurnId !== 'string' || !firstTurnId) throw Error('Codex turn ID missing');
    beginNativeTurn(firstTurnId);
    for (const msg of buffered) observe(msg);
    buffered = null;
    if (!terminal && !waitingForGoalTurn) publishSteer();
    await done;
  } catch { fail(signal?.aborted ? 'Codex stopped' : 'Codex app-server request failed'); }
  finally {
    signal?.removeEventListener('abort', onAbort);
    clearTimeout(idleTimer); invalidate(); failPending();
    if (child && !closed) {
      child.stdin.end();
      const exited = () => new Promise(resolve => {
        if (closed) return resolve(true);
        const timer = setTimeout(() => { child.off('close', onClose); resolve(false); }, 3000);
        const onClose = () => { clearTimeout(timer); resolve(true); };
        child.once('close', onClose);
      });
      if (!await exited()) {
        child.kill('SIGTERM');
        if (!await exited()) { child.kill('SIGKILL'); await exited(); }
      }
    }
  }
  return { res: { code: parsedOut.turnCompleted ? 0 : 1, timedOut }, parsedOut, model };
}
