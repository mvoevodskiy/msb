import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createTurnText } from '../adapters/turn-text.mjs';
import { runCursorAcpTurn } from '../adapters/cursor-acp.mjs';

const session = '11111111-1111-4111-8111-111111111111';

// Recorded shape of the 14.12 Cursor turn: narration, tools, narration, tools, final answer.
const EVENTS = [
  ['text', 'Приступаю к внедрению UX v2 в живой редактор.\n'],
  ['tool'], ['tool_update'],
  ['text', 'Добавляю хелперы в logic, переписываю ApprovalPage.\n'],
  ['tool'],
  ['text', 'Добавляю тесты и запускаю проверку сборки.\n'],
  ['tool'],
  ['text', 'Готово: v2 UX в live.\n\n### Что внедрено\n\n- '],
  ['text', '\x60apps/editor\x60: build ✓'],
];
const FINAL = 'Готово: v2 UX в live.\n\n### Что внедрено\n\n- \x60apps/editor\x60: build ✓';

test('final answer is the text after the last tool call', () => {
  const t = createTurnText();
  for (const [kind, text] of EVENTS) kind === 'text' ? t.text(text) : kind === 'tool' ? t.tool() : null;
  assert.equal(t.final(), FINAL);
});

test('no tool call: whole text; nothing after the last tool call: whole text is kept', () => {
  const t = createTurnText();
  t.text('Ответ '); t.text('целиком.');
  assert.equal(t.final(), 'Ответ целиком.');
  t.tool();
  assert.equal(t.final(), 'Ответ целиком.');
  t.text('  \n');
  assert.equal(t.final(), 'Ответ целиком.');
  t.reset();
  assert.equal(t.final(), '');
});

function peer(events) {
  const updates = events.map(([kind, text]) => kind === 'text'
    ? { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }
    : { sessionUpdate: kind === 'tool' ? 'tool_call' : 'tool_call_update', toolCallId: 't1', title: 'Edit' });
  return '#!/usr/bin/env node\n' + [
    "const readline = require('node:readline');",
    "const send = (...m) => process.stdout.write(m.map(x => JSON.stringify(x)).join('\\n') + '\\n');",
    "const session = " + JSON.stringify(session) + ";",
    "const updates = " + JSON.stringify(updates) + ";",
    "readline.createInterface({ input: process.stdin }).on('line', line => {",
    "  const m = JSON.parse(line); if (!m.id) return;",
    "  if (m.method === 'initialize') return send({ jsonrpc:'2.0', id:m.id, result:{ protocolVersion:1, agentCapabilities:{}, authMethods:[{id:'cursor_login'}] } });",
    "  if (m.method === 'authenticate') return send({ jsonrpc:'2.0', id:m.id, result:{} });",
    "  if (m.method === 'session/new' || m.method === 'session/load') return send({ jsonrpc:'2.0', id:m.id, result:{ sessionId: session } });",
    "  if (m.method === 'session/prompt') return send(...updates.map(update => ({ jsonrpc:'2.0', method:'session/update', params:{ sessionId: session, update } })), { jsonrpc:'2.0', id:m.id, result:{ stopReason:'end_turn' } });",
    "});",
  ].join('\n') + '\n';
}

test('Cursor ACP turn drops interim narration before tool calls', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'turn-text-'));
  const bin = path.join(dir, 'agent');
  await fs.writeFile(bin, peer(EVENTS), { mode: 0o700 });
  try {
    const out = await runCursorAcpTurn({ bin, cwd: dir, childEnv: { ...process.env }, prompt: 'делай', timeoutMs: 10000 });
    assert.equal(out.parsedOut.turnCompleted, true);
    assert.equal(out.parsedOut.text, FINAL);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

import { runGrokAcpTurn } from '../adapters/grok-acp.mjs';
import { openClawFrames } from '../../agent/openclaw-protocol.mjs';

function grokPeer(events) {
  const updates = events.map(([kind, text]) => kind === 'text'
    ? { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }
    : { sessionUpdate: kind === 'tool' ? 'tool_call' : 'tool_call_update', toolCallId: 't1', title: 'Edit' });
  return '#!/usr/bin/env node\n' + [
    "const readline = require('node:readline');",
    "const send = x => process.stdout.write(JSON.stringify(x) + '\\n');",
    "const session = 'bf4fd6ef-0ad8-46c3-9486-5422d21d7ac2';",
    "const updates = " + JSON.stringify(updates) + ";",
    "readline.createInterface({ input: process.stdin }).on('line', line => {",
    "  const m = JSON.parse(line); if (!m.id) return;",
    "  if (m.method === 'initialize') return send({ jsonrpc:'2.0', id:m.id, result:{ protocolVersion:1, agentCapabilities:{}, authMethods:[{id:'cached_token'}] } });",
    "  if (m.method === 'authenticate') return send({ jsonrpc:'2.0', id:m.id, result:{} });",
    "  if (m.method === 'session/new' || m.method === 'session/load') return send({ jsonrpc:'2.0', id:m.id, result:{ sessionId: session } });",
    "  if (m.method === 'session/prompt') { for (const update of updates) send({ jsonrpc:'2.0', method:'session/update', params:{ sessionId: session, update } }); return send({ jsonrpc:'2.0', id:m.id, result:{ stopReason:'end_turn' } }); }",
    "});",
  ].join('\n') + '\n';
}

test('Grok ACP turn drops interim narration before tool calls', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'turn-text-grok-'));
  const bin = path.join(dir, 'grok');
  await fs.writeFile(bin, grokPeer(EVENTS), { mode: 0o700 });
  try {
    const out = await runGrokAcpTurn({ bin, cwd: dir, childEnv: { ...process.env, XAI_API_KEY: undefined }, prompt: 'делай', timeoutMs: 10000, onSteerReady() {} });
    assert.equal(out.parsedOut.turnCompleted, true, out.parsedOut.turnFailed);
    assert.equal(out.parsedOut.text, FINAL);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('OpenClaw ACP stream keeps the text after the last tool call', () => {
  const frames = openClawFrames();
  for (const [kind, text] of EVENTS) {
    const update = kind === 'text'
      ? { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }
      : { sessionUpdate: kind === 'tool' ? 'tool_call' : 'tool_call_update', kind: 'edit' };
    frames.line(JSON.stringify({ method: 'session/update', params: { sessionId: 's', update } }));
  }
  assert.equal(frames.result.text.trim(), FINAL);
});
