/**
 * Telegram topic FIFO → [agent](../src/agent/turn.mjs) → native Codex goal
 * events at the [app-server boundary](../src/providers/adapters/codex-app-server.mjs).
 * Telegram and the native peer are synthetic. The bot and shim are real.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { runAgentTurn } from '../src/agent/turn.mjs';
import { loadState, saveState } from '../src/state.mjs';
import { fixture } from './helpers/menu-fixture.mjs';

const firstThread = '01912345-1234-7123-8123-123456789abc';
const secondThread = '01912345-1234-7123-8123-123456789def';
const shim = new URL('../src/providers/shim/run-turn.mjs', import.meta.url).href;
const networkGuard = new URL('../src/providers/tests/reference/fixtures/network-deny.mjs', import.meta.url).href;

async function waitFor(predicate, message) {
  const deadline = Date.now() + 8000;
  while (!(await predicate())) {
    if (Date.now() >= deadline) assert.fail(message);
    await sleep(15);
  }
}

test('a Codex goal holds the Telegram FIFO and finishes in its topic', { timeout: 20_000 }, async t => {
  const failures = [];
  const f = await fixture(t, async options => {
    const result = await runAgentTurn(options);
    if (!result.ok) failures.push(result.text);
    return result;
  });
  const bin = path.join(f.home, '.local', 'bin');
  const codexProfile = path.join(f.home, 'codex-profile');
  const sessions = path.join(codexProfile, 'sessions');
  const trace = path.join(f.home, 'goal-progress');
  const release = path.join(f.home, 'finish-goal');
  await Promise.all([bin, sessions].map(dir => fs.mkdir(dir, { recursive: true })));
  await Promise.all([firstThread, secondThread].map(id => fs.writeFile(path.join(sessions, `rollout-fixture-${id}.jsonl`), '')));
  await fs.writeFile(path.join(bin, 'claude'), `#!${process.execPath}\nawait import(${JSON.stringify(shim)});\n`, { mode: 0o700 });
  const peer = `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
const trace = ${JSON.stringify(trace)}, release = ${JSON.stringify(release)};
let threadId, first;
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
const event = (method, params) => send({method, params:{threadId, ...params}});
const goal = (turnId, status) => event('thread/goal/updated', {turnId, goal:{threadId, status}});
const finish = (id, text) => event('turn/completed', {turn:{id, status:'completed',
  items:[{id, type:'agentMessage', text}]}});
if (!process.argv.includes('app-server')) process.exit(2);
readline.createInterface({input:process.stdin}).on('line', line => {
  const {method, id, params} = JSON.parse(line);
  if (method === 'initialize') send({id, result:{}});
  if (method === 'thread/resume') {
    threadId = params.threadId;
    first = threadId === '${firstThread}';
    if (!first && threadId !== '${secondThread}') process.exit(3);
    send({id, result:{thread:{id:threadId}}});
    if (first) goal(null, 'active');
  }
  if (method !== 'turn/start') return;
  if (params.threadId !== threadId) process.exit(4);
  fs.appendFileSync(trace, first ? 'goal request\\n' : 'queued request\\n');
  send({id, result:{turn:{id:'first'}}});
  if (!first) return finish('first', 'queued answer');
  finish('first', 'intermediate checkpoint');
  event('turn/started', {turn:{id:'next', status:'inProgress'}});
  fs.appendFileSync(trace, 'native continuation\\n');
  const wait = setInterval(() => {
    if (!fs.existsSync(release)) return;
    clearInterval(wait);
    goal('next', 'complete');
    finish('next', 'goal answer');
  }, 20);
  wait.unref();
});`;
  await fs.writeFile(path.join(bin, 'codex'), peer, { mode: 0o700 });
  Object.assign(process.env, {
    CODEX_HOME: codexProfile,
    PATH: [bin, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
    OPENAI_API_KEY: 'fixture-only',
    NODE_OPTIONS: `--import=${networkGuard}`,
  });
  await saveState({
    engine: 'cc', extAuthBypass: 'codex', privateTopicPilot: true, dailySpendLimit: 10,
    privateTopics: { ready: true, chatId: 42, topics: {
      17: { name: 'Goal topic', providerId: 'codex', sessionId: `ext:codex:${firstThread}` },
      18: { name: 'Queued topic', providerId: 'codex', sessionId: `ext:codex:${secondThread}` },
    } },
  });

  let update = 0;
  const send = (text, thread) => f.bot.handleUpdate({ update_id: ++update, message: {
    message_id: update, date: 1, chat: { id: 42, type: 'private' }, from: { id: 42 }, text,
    is_topic_message: true, message_thread_id: thread,
  } });
  const readTrace = () => fs.readFile(trace, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  const displayed = text => [...f.messages, ...f.edits].some(message => message.includes(text));

  await send('run my goal', 17);
  await waitFor(async () => {
    const steps = await readTrace();
    assert.equal(failures.length, 0, `${failures.at(-1)} ${steps}`);
    return steps.includes('native continuation');
  }, 'the native continuation must start');
  await send('another topic message', 18);
  await waitFor(() => displayed('⏳ в очереди'), 'the other topic must enter the FIFO');
  assert.equal(await readTrace(), 'goal request\nnative continuation\n');
  assert.equal(displayed('intermediate checkpoint'), false);

  await fs.writeFile(release, '');
  await waitFor(() => displayed('goal answer') && displayed('queued answer'), 'both final replies must be delivered');
  assert.equal(await readTrace(), 'goal request\nnative continuation\nqueued request\n');
  assert.equal(displayed('intermediate checkpoint'), false);
  const { state } = await loadState();
  assert.equal(state.privateTopics.topics[17].sessionId, `ext:codex:${firstThread}`);
  assert.equal(state.privateTopics.topics[18].sessionId, `ext:codex:${secondThread}`);
});
