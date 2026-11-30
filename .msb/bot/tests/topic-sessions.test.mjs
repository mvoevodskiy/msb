/**
 * Topic registry, compact offer and native-file presence. No Telegram network.
 * [Registry](../src/sessions/topic.mjs), [files](../src/telegram/topic-native.mjs),
 * [save](../src/agent/session-result.mjs).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { applySessionResult } from '../src/agent/session-result.mjs';
import {
  clearTopicSession, compactDecision, commandOf, isManagementCommand, sessionTopicName,
} from '../src/sessions/topic.mjs';
import { nativeSessionPresent, readTopicTranscriptTail, appendTopicTranscript } from '../src/telegram/topic-native.mjs';

const codex = 'ext:codex:01234567-89ab-cdef-0123-456789abcdef';

test('a saved session gets a short unique topic name', () => {
  const first = sessionTopicName({ firstPrompt: '  Починить\nоплату  ' }, []);
  assert.equal(first, 'Починить оплату');
  const second = sessionTopicName({ firstPrompt: 'Починить оплату' }, [first]);
  assert.equal(second, 'Починить оплату 2');
  const long = sessionTopicName({ firstPrompt: 'я'.repeat(200) }, []);
  assert.equal([...long].length, 80);
});

test('settings commands move, while compact stays in the dialogue', () => {
  assert.equal(isManagementCommand('/sessions@Bot'), true);
  assert.equal(isManagementCommand('/newtask'), true);
  assert.equal(commandOf('/compact now'), 'compact');
  assert.equal(isManagementCommand('/compact'), false);
  assert.equal(isManagementCommand('/clear'), false);
});

test('the compact offer is sent once per crossing of 70 percent', () => {
  assert.equal(compactDecision(false, 69), 'keep');
  assert.equal(compactDecision(false, 70), 'offer');
  assert.equal(compactDecision(true, 91), 'keep');
  assert.equal(compactDecision(true, 40), 'clear');
  assert.equal(compactDecision(false, null), 'keep');
});

test('a topic keeps its session when the global pointer belongs to another topic', () => {
  const state = {
    engine: 'cc', extAuthBypass: 'codex', ccSessionId: 'ext:codex:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    sessionHistory: [],
    privateTopics: { chatId: 1, topics: { 7: { name: 'Оплата', generation: 2 } } },
  };
  const result = {
    sessionId: codex, providerId: 'codex', spawned: true, sessionIdObserved: true, isError: false,
    usage: { input_tokens: 3 }, context: { contextTokens: 80, contextWindow: 100 }, model: 'gpt',
  };
  const saved = applySessionResult(state, {
    snapshot: { ...state, ccSessionId: undefined }, reservation: null, result, prompt: 'привет', signal: undefined,
    topic: { threadId: 7, generation: 2, providerId: 'codex', project: 'pay' },
  });
  assert.equal(saved.privateTopics.topics[7].sessionId, codex);
  assert.equal(saved.privateTopics.topics[7].providerId, 'codex');
  assert.equal(saved.privateTopics.topics[7].project, 'pay');
  assert.equal(saved.ccSessionId, codex);
  assert.equal(saved.sessionHistory[0].id, codex);
});

test('clearing one topic does not drop the session id of another', () => {
  const state = {
    ccSessionId: codex,
    privateTopics: { topics: {
      4: { name: 'A', sessionId: codex, generation: 0 },
      9: { name: 'B', sessionId: 'ext:codex:bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', generation: 1 },
    } },
  };
  assert.equal(clearTopicSession(state, 4), true);
  assert.equal(state.privateTopics.topics[4].sessionId, undefined);
  assert.equal(state.privateTopics.topics[4].generation, 1);
  assert.equal(state.ccSessionId, undefined);
  assert.equal(state.privateTopics.topics[9].sessionId, 'ext:codex:bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb');
});

test('a Codex session is present only when its rollout file is the only match', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'msb-topic-'));
  const root = path.join(home, 'sessions');
  await fs.mkdir(root, { recursive: true });
  const env = { HOME: home, CODEX_HOME: home };
  assert.equal(await nativeSessionPresent(codex, 'codex', env), false);
  await fs.writeFile(path.join(root, `rollout-${codex.slice(10)}.jsonl`), '{}\n');
  assert.equal(await nativeSessionPresent(codex, 'codex', env), true);
  await fs.writeFile(path.join(root, `copy-${codex.slice(10)}.jsonl`), '{}\n');
  assert.equal(await nativeSessionPresent(codex, 'codex', env), false);
});

test('a topic transcript keeps the dialogue and returns its tail', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'msb-topic-text-'));
  const env = { HOME: root, MSB_BOT_ID: 'topic-test' };
  await appendTopicTranscript(12, 'первый', 'ответ', env);
  const tail = await readTopicTranscriptTail(12, env);
  assert.match(tail, /первый/);
  assert.match(tail, /ответ/);
});
