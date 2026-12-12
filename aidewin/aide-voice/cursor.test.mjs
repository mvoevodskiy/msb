import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import {EventEmitter} from 'node:events';
import {syncBuiltinESMExports} from 'node:module';
import {PassThrough, Writable} from 'node:stream';
import {setImmediate as flush} from 'node:timers/promises';

function peer(name, handle) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const sessions = new Set();
  function emit(message) { child.stdout.write(JSON.stringify(message) + '\n'); }
  child.stdin = new Writable({write(bytes, _enc, done) {
    const request = JSON.parse(bytes);
    done();
    queueMicrotask(() => {
      const {id, method, params} = request;
      if (handle?.({name, method, child, sessions})) return;
      if (method === 'initialize') emit({id, result: {}});
      if (method === 'session/new') {
        const sessionId = name + '-' + (sessions.size + 1);
        sessions.add(sessionId);
        emit({id, result: {sessionId, modes: {currentModeId: 'ask'}}});
        if (!handle?.({name, method: 'commands', child, sessions})) {
          emit({method: 'session/update', params: {sessionId, update: {sessionUpdate: 'available_commands_update'}}});
        }
      }
      if (method === 'session/prompt') {
        if (!sessions.has(params.sessionId)) { emit({id, error: {code: -1}}); return; }
        emit({method: 'session/update', params: {sessionId: params.sessionId,
          update: {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'Готово'}}}});
        emit({id, result: {stopReason: 'end_turn'}});
      }
    });
  }});
  return child;
}

async function harness(t, key, handle) {
  const peers = [];
  for (const key of ['CURSOR_API_KEY', 'AIDE_CURSOR_AUTH_HOME']) {
    const previous = process.env[key];
    delete process.env[key];
    t.after(() => { if (previous !== undefined) process.env[key] = previous; });
  }
  const spawn = t.mock.method(childProcess, 'spawn', () => {
    const child = peer(String(peers.length + 1), handle);
    peers.push(child);
    return child;
  });
  syncBuiltinESMExports();
  const api = await import('./cursor.mjs?fixture=' + key);
  t.after(() => {
    api.stopCursorAgent();
    for (const peer of peers) peer.emit('close');
    spawn.mock.restore();
    syncBuiltinESMExports();
  });
  return {api, peers, ask: () => api.answerWithCursor([{role: 'user', content: 'Привет'}])};
}

test('a new ACP process supplies its own prepared sessions after a normal close', async t => {
  const {api, peers, ask} = await harness(t, 'restart');
  await api.warmCursorAgent();
  peers[0].emit('close');
  assert.equal(await ask(), 'Готово');
  assert.equal(peers.length, 2);
});

test('a late close and partial stdout from a retired process leave replacement startup intact', {timeout: 2000}, async t => {
  let first;
  const {api, peers, ask} = await harness(t, 'late-close', ({name, method}) => {
    if (name === '2' && method === 'initialize') {
      first.stdout.write('unfinished reply');
      first.emit('close');
    }
  });
  await api.warmCursorAgent();
  first = peers[0];
  first.stdout.write(Buffer.from([0xd0]));
  first.emit('error', new Error('fixture transport closed'));
  assert.equal(await ask(), 'Готово');
});

test('a pending command wait cannot add the old session after a restart', {timeout: 2000}, async t => {
  let commandWait;
  const waiting = new Promise(resolve => { commandWait = resolve; });
  const {api, peers, ask} = await harness(t, 'command-wait', ({name, method, sessions}) => {
    if (name === '1' && method === 'commands' && sessions.size === 3) {
      commandWait();
      return true;
    }
  });
  await api.warmCursorAgent();
  await ask();
  await ask();
  await waiting;
  await flush();
  peers[0].emit('close');
  assert.equal(await ask(), 'Готово');
});
