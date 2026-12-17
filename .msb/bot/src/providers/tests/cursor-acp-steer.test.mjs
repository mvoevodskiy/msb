/** Fake ACP peer: second session/prompt cancels the first (Cursor send-now). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runCursorAcpTurn } from '../adapters/cursor-acp.mjs';
import { runCursorTurn } from '../adapters/cursor.mjs';

const session = '11111111-1111-4111-8111-111111111111';
const otherSession = '22222222-2222-4222-8222-222222222222';

const peer = `#!/usr/bin/env node
const readline = require('node:readline');
const send = (...messages) => process.stdout.write(messages.map(x => JSON.stringify(x)).join('\\n') + '\\n');
const session = '${session}';
let firstPromptId = null;
const reader = readline.createInterface({ input: process.stdin });
reader.on('line', line => {
  const m = JSON.parse(line);
  if (!m.id) return;
  if (m.method === 'initialize') return send({ jsonrpc:'2.0', id:m.id, result:{ protocolVersion:1, agentCapabilities:{}, authMethods:[{id:'cursor_login'}] } });
  if (m.method === 'authenticate') return send({ jsonrpc:'2.0', id:m.id, result:{} });
  if (m.method === 'session/new' || m.method === 'session/load') return send({ jsonrpc:'2.0', id:m.id, result:{ sessionId: session } });
  if (m.method === 'session/prompt') {
    const text = (m.params?.prompt || []).map(p => p.text).join('');
    if (firstPromptId == null) {
      firstPromptId = m.id;
      send({ jsonrpc:'2.0', method:'session/update', params:{ sessionId:session, update:{ sessionUpdate:'tool_call', toolCallId:'t1', title:'sleep' } } });
      return;
    }
    // Both responses can arrive in one read before the caller awaits the replacement.
    send(
      { jsonrpc:'2.0', id:firstPromptId, result:{ stopReason:'cancelled' } },
      { jsonrpc:'2.0', method:'session/update', params:{ sessionId:session, update:{ sessionUpdate:'agent_message_chunk', content:{ type:'text', text: text.includes('STEER') ? 'STEERED_OK' : 'NEXT' } } } },
      { jsonrpc:'2.0', id:m.id, result:{ stopReason:'end_turn' } },
    );
  }
});
`;

test('Cursor ACP steer send-now accepts and replaces turn text', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cursor-acp-'));
  const bin = path.join(dir, 'agent');
  await fs.writeFile(bin, peer, { mode: 0o700 });
  let handle;
  let status;
  try {
    const out = await runCursorAcpTurn({
      bin,
      cwd: dir,
      childEnv: { ...process.env },
      prompt: 'do work',
      timeoutMs: 5000,
      onSteerReady: (h) => {
        if (!h) return;
        handle = h;
        setTimeout(() => {
          h.steer('STEER now').then((r) => { status = r.status; });
        }, 20);
      },
    });
    assert.equal(status, 'accepted');
    assert.equal(out.parsedOut.turnCompleted, true);
    assert.match(out.parsedOut.text, /STEERED_OK/);
    assert.equal(out.parsedOut.sessionId, session);
    assert.deepEqual(await handle.steer('late'), { status: 'rejected' });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

/** session/load replays prior agent_message_chunk; reply must ignore them. */
const peerReplay = `#!/usr/bin/env node
const readline = require('node:readline');
const fs = require('node:fs');
const send = x => process.stdout.write(JSON.stringify(x) + '\\n');
const session = '${session}';
const reader = readline.createInterface({ input: process.stdin });
reader.on('line', line => {
  const m = JSON.parse(line);
  if (!m.id) return;
  if (process.env.TOPIC_ACP_TRACE) fs.appendFileSync(process.env.TOPIC_ACP_TRACE, m.method + '\\n');
  if (m.method === 'initialize') return send({ jsonrpc:'2.0', id:m.id, result:{ protocolVersion:1, agentCapabilities:{}, authMethods:[{id:'cursor_login'}] } });
  if (m.method === 'authenticate') return send({ jsonrpc:'2.0', id:m.id, result:{} });
  if (m.method === 'session/load') {
    if (process.env.TOPIC_ACP_LOAD === 'reject') return send({ jsonrpc:'2.0', id:m.id, error:{ code:-32603, message:'Fixture unavailable' } });
    if (process.env.TOPIC_ACP_LOAD === 'other') return send({ jsonrpc:'2.0', id:m.id, result:{ sessionId:'${otherSession}' } });
    send({ jsonrpc:'2.0', method:'session/update', params:{ sessionId:session, update:{ sessionUpdate:'agent_message_chunk', content:{ type:'text', text:'OLD_REPLY_1\\n' } } } });
    send({ jsonrpc:'2.0', method:'session/update', params:{ sessionId:session, update:{ sessionUpdate:'agent_message_chunk', content:{ type:'text', text:'OLD_REPLY_2\\n' } } } });
    return send({ jsonrpc:'2.0', id:m.id, result:{ sessionId: session } });
  }
  if (m.method === 'session/new') return send({ jsonrpc:'2.0', id:m.id, result:{ sessionId: session } });
  if (m.method === 'session/prompt') {
    send({ jsonrpc:'2.0', method:'session/update', params:{ sessionId:session, update:{ sessionUpdate:'agent_message_chunk', content:{ type:'text', text:'ONLY_NEW' } } } });
    return send({ jsonrpc:'2.0', id:m.id, result:{ stopReason:'end_turn' } });
  }
});
`;

test('Cursor ACP ignores session/load transcript replay in reply text', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cursor-acp-replay-'));
  const bin = path.join(dir, 'agent');
  await fs.writeFile(bin, peerReplay, { mode: 0o700 });
  try {
    const out = await runCursorAcpTurn({
      bin,
      cwd: dir,
      childEnv: { ...process.env },
      resumeId: session,
      prompt: 'short ask',
      timeoutMs: 5000,
      onSteerReady: () => {},
    });
    assert.equal(out.parsedOut.turnCompleted, true);
    assert.equal(out.parsedOut.text, 'ONLY_NEW');
    assert.doesNotMatch(out.parsedOut.text, /OLD_REPLY/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

for (const [load, scoped] of [['reject', true], ['other', true], ['reject', false]]) {
  test(`Cursor ACP load ${load} with scoped topic=${scoped}`, async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cursor-topic-acp-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    await fs.writeFile(path.join(dir, 'agent'), peerReplay.replace('/usr/bin/env node', process.execPath), { mode: 0o700 });
    const trace = path.join(dir, 'calls');
    const env = {
      HOME: dir, PATH: [dir, '/usr/bin', '/bin'].join(path.delimiter), CURSOR_API_KEY: 'fixture-key',
      TOPIC_ACP_TRACE: trace, TOPIC_ACP_LOAD: load, MSB_PINNED_TOPIC_RESUME: scoped ? '1' : undefined,
    };
    const out = await runCursorTurn({
      prompt: 'fixture topic task', parsed: { resume: `ext:cursor:${session}` }, cwd: dir,
      env, onSteerReady() {}, signal: AbortSignal.timeout(5000),
    });
    assert.equal(out.ok, !scoped);
    const methods = (await fs.readFile(trace, 'utf8')).trim().split('\n');
    assert.deepEqual(methods.slice(2), scoped ? ['session/load'] : ['session/load', 'session/new', 'session/prompt']);
  });
}

/** Project switch: a never-trusted cwd must not break the ACP turn. */
const peerTrust = `#!/usr/bin/env node
const readline = require('node:readline');
const send = x => process.stdout.write(JSON.stringify(x) + '\\n');
const session = '${session}';
const trusted = process.argv.slice(2).some(a => ['--trust', '--yolo', '--force', '-f'].includes(a));
const reader = readline.createInterface({ input: process.stdin });
reader.on('line', line => {
  const m = JSON.parse(line);
  if (!m.id) return;
  if (m.method === 'initialize') return send({ jsonrpc:'2.0', id:m.id, result:{ protocolVersion:1, agentCapabilities:{}, authMethods:[{id:'cursor_login'}] } });
  if (m.method === 'authenticate') return send({ jsonrpc:'2.0', id:m.id, result:{} });
  if (m.method === 'session/new' || m.method === 'session/load') {
    if (!trusted) return send({ jsonrpc:'2.0', id:m.id, error:{ code:-32600, message:'Invalid request: Workspace Trust Required: ' + m.params.cwd + ' is not trusted.' } });
    return send({ jsonrpc:'2.0', id:m.id, result:{ sessionId: session } });
  }
  if (m.method === 'session/prompt') {
    send({ jsonrpc:'2.0', method:'session/update', params:{ sessionId:session, update:{ sessionUpdate:'agent_message_chunk', content:{ type:'text', text:'TRUST_OK' } } } });
    send({ jsonrpc:'2.0', id:m.id, result:{ stopReason:'end_turn' } });
  }
});
`;

test('Cursor ACP trusts the project cwd after a project switch', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cursor-acp-trust-'));
  const bin = path.join(dir, 'agent');
  const project = path.join(dir, 'projects', 'mill');
  await fs.mkdir(project, { recursive: true });
  await fs.writeFile(bin, peerTrust, { mode: 0o700 });
  try {
    for (const resumeId of [undefined, session]) {
      const out = await runCursorAcpTurn({
        bin, cwd: project, childEnv: { ...process.env }, prompt: 'hi', resumeId, timeoutMs: 5000,
      });
      assert.equal(out.parsedOut.turnFailed, null);
      assert.equal(out.parsedOut.turnCompleted, true);
      assert.match(out.parsedOut.text, /TRUST_OK/);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
