/**
 * Fresh bot process per foreground input → real runner/shim/app-server protocol →
 * isolated fake native history. No network or user credentials.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout } from 'node:timers/promises';
import { loadState, saveState } from '../src/state.mjs';
import { readPrivateTopicSessionId } from '../src/sessions/private-topic.mjs';
import { loadStore, setSession } from '../../../overlay/bot/ext/store.mjs';
import { switchProviderSession } from '../../../overlay/bot/ext/provider-sessions.mjs';

const exec = promisify(execFile);
const shim = fileURLToPath(new URL('../../../overlay/bot/ext/shim/bin/', import.meta.url));
const guard = new URL('../../../overlay/bot/ext/tests/reference/fixtures/network-deny.mjs', import.meta.url);
const runner = new URL('../src/agent/turn.mjs', import.meta.url);
const run = `import {runAgentTurn} from ${JSON.stringify(runner.href)};
  const out = await runAgentTurn({...JSON.parse(process.argv[1]), onSteerReady() {}});
  console.log(JSON.stringify({ok:out.ok,text:out.text,error:out.error}));`;

async function fixture(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'msb-private-topic-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const bin = path.join(home, 'bin'), workspace = path.join(home, 'workspace');
  const native = path.join(home, 'native-fixture'), profile = path.join(home, 'codex-profile');
  const project = path.join(home, 'projects', 'work');
  await Promise.all([bin, workspace, native, profile, project].map(dir => fs.mkdir(dir, { recursive: true })));
  await fs.copyFile(new URL('./fixtures/private-topic-codex.mjs', import.meta.url), path.join(bin, 'codex'));
  await fs.chmod(path.join(bin, 'codex'), 0o700);
  await fs.writeFile(path.join(profile, 'auth.json'), JSON.stringify({ tokens: { access_token: 'fixture' } }));
  const env = { HOME: home, CODEX_HOME: profile, NODE_OPTIONS: '--import=' + guard.href,
    PATH: [shim, bin, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
    MSB_RUNTIME_PROFILE: 'jar1', MSB_WORKSPACE_DIR: workspace, MSB_BOT_ID: 'default',
    // A normal turn must never inherit the internal, per-child store suppression.
    MSB_CODEX_TOPIC_SESSION: '1' };
  const primaryId = randomUUID(), stale = randomUUID(), session = 'ext:codex:' + primaryId;
  await fs.writeFile(path.join(native, primaryId), 'primary memory');
  await fs.writeFile(path.join(native, stale), 'stale store memory');
  const first = { engine: 'cc', extAuthBypass: 'codex', ccSessionId: session, activeProject: 'work',
    parkedCcSessions: { claude: 'fixture-claude' }, lastCcUsage: { sessionId: session },
    pendingCcSessionStarts: { codex: 'unrelated reservation' }, privateTopicPilot: true,
    privateTopics: { chatId: 42, primaryThreadId: 11, topics: {
      11: { name: 'Primary', primary: true }, 22: { name: 'Second' }, 33: { name: 'Third' },
    } },
  };
  await saveState(first, env);
  await setSession('codex', stale, env);
  const read = async () => (await loadState(env)).state;
  const change = async fn => { const state = await read(); fn(state); await saveState(state, env); };
  const trace = async () => (await fs.readFile(path.join(native, 'trace'), 'utf8')).trim().split('\n').map(JSON.parse);
  const turn = async (threadId, prompt, chatId = 42) => {
    const args = { prompt, telegramTopic: { chatId, threadId }, bootstrapScope: `${chatId}:42:${threadId || 0}` };
    const out = await exec(process.execPath, ['--input-type=module', '-e', run, JSON.stringify(args)],
      { env, timeout: 10000 });
    return JSON.parse(out.stdout);
  };
  return { home, env, native, project, first, session, primaryId, stale, read, change, trace, turn };
}

test('two registered Codex topics and the primary alias keep separate native history across bot restarts', async t => {
  const f = await fixture(t);
  assert.equal((await f.turn(22, 'topic B')).text, 'empty');
  assert.equal((await f.turn(33, 'topic C')).text, 'empty');
  const secondary = await f.read();
  assert.equal(secondary.ccSessionId, f.session);
  assert.deepEqual(secondary.lastCcUsage, f.first.lastCcUsage);
  assert.deepEqual(secondary.parkedCcSessions, f.first.parkedCcSessions);
  assert.deepEqual(secondary.pendingCcSessionStarts, f.first.pendingCcSessionStarts);
  assert.equal(secondary.sessionHistory, undefined);
  assert.equal((await loadStore(f.env)).sessions.codex, f.stale);
  assert.equal((await f.turn(22, 'topic B2')).text, 'topic B');
  assert.equal((await f.turn(11, 'owner in primary')).text, 'primary memory');
  assert.equal((await f.turn(undefined, 'owner outside thread')).text, 'owner in primary');
  assert.equal((await f.turn(1, 'owner in General')).text, 'owner outside thread');
  assert.equal((await f.turn(33, 'topic C2')).text, 'topic C');
  assert.equal((await loadStore(f.env)).sessions.codex, f.stale);
  const final = await f.read();
  assert.equal(final.privateTopics.topics[11].binding.sessionId, f.session);
  assert.equal(final.ccSessionId, f.session);
  assert.ok(final.sessionHistory.some(row => row.id === f.session && row.providerId === 'codex'));
  const events = await f.trace();
  assert.deepEqual(events.map(e => e.method), ['thread/start', 'thread/start', ...Array(5).fill('thread/resume')]);
  assert.deepEqual(events.map(e => e.threadId), [events[0].threadId, events[1].threadId, events[0].threadId,
    f.primaryId, f.primaryId, f.primaryId, events[1].threadId]);
  assert.notEqual(events[0].threadId, events[1].threadId);
  const physical = await fs.realpath(f.project);
  for (const e of events) assert.equal(await fs.realpath(e.cwd), physical);
});

test('failed topic turns and provider changes preserve the native topic and active/parked owner slots', async t => {
  const f = await fixture(t);
  assert.equal((await f.turn(22, 'remember')).text, 'empty');
  assert.equal((await f.turn(22, 'fail')).ok, false);
  const late = f.turn(22, 'wait');
  try {
    for (let end = Date.now() + 7000; !await fs.access(path.join(f.native, 'waiting')).then(() => true, () => false);) {
      if (Date.now() > end) throw Error('Synthetic turn did not start');
      await setTimeout(15);
    }
    await f.change(state => { switchProviderSession(state, 'codex', 'claude'); delete state.extAuthBypass; });
  } finally { await fs.writeFile(path.join(f.native, 'release'), ''); }
  assert.equal((await late).text, 'remember');
  const away = await f.read();
  assert.equal(away.ccSessionId, 'fixture-claude');
  assert.equal(away.parkedCcSessions.codex, f.session);
  assert.equal((await f.turn(22, 'while parked')).text, 'wait');
  assert.equal((await f.turn(11, 'primary while parked')).text, 'primary memory');
  const parked = await f.read();
  assert.equal(parked.ccSessionId, 'fixture-claude');
  assert.equal(parked.parkedCcSessions.codex, f.session);
  assert.equal(parked.privateTopics.topics[11].binding.sessionId, f.session);
  assert.ok(parked.sessionHistory.some(row => row.id === f.session && row.providerId === 'codex'));
  await f.change(state => { switchProviderSession(state, 'claude', 'codex'); state.extAuthBypass = 'codex'; });
  assert.equal((await f.turn(22, 'again')).text, 'while parked');
  assert.equal((await f.read()).ccSessionId, f.session);
  assert.equal((await loadStore(f.env)).sessions.codex, f.stale);
});

test('registered topics retain their project when the default project changes', async t => {
  const f = await fixture(t);
  assert.equal((await f.turn(55, 'unregistered')).error, 'topic_unknown');
  assert.equal((await f.turn(22, 'other chat', 99)).text, 'primary memory');
  assert.equal((await f.turn(22, 'project one')).text, 'empty');
  await f.change(state => { delete state.activeProject; });
  assert.equal((await f.turn(22, 'project two')).text, 'project one');
  const topic = (await f.read()).privateTopics.topics[22].binding;
  assert.equal(topic.project, 'work');
  assert.equal(topic.cwd, await fs.realpath(f.project));
  await f.change(state => { state.privateTopicPilot = false; });
  assert.equal((await f.turn(55, 'pilot off')).text, 'other chat');
  assert.equal((await f.trace()).length, 4);
});

test('a stale reservation and copied primary binding cannot start another topic', async t => {
  const f = await fixture(t);
  await f.change(state => { state.privateTopics.topics[22].pendingCodexTurn = 'from previous process'; });
  assert.equal((await f.turn(22, 'fail')).ok, false);
  assert.equal((await f.read()).privateTopics.topics[22].pendingTopicTurn, undefined);
  const cwd = await fs.realpath(f.project), profileDir = await fs.realpath(f.env.CODEX_HOME);
  await f.change(state => {
    delete state.privateTopics.topics[22].binding;
    state.privateTopics.topics[22].codexSession = { sessionId: f.session, cwd, profileDir };
  });
  const before = await f.trace();
  const conflict = await f.turn(22, 'conflicting legacy ID');
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error, 'topic_binding');
  assert.deepEqual(await f.trace(), before, 'conflict must not launch a native turn');
  assert.equal((await f.turn(1, 'owner')).text, 'primary memory');
  assert.deepEqual((await f.trace()).map(row => row.method), ['thread/start', 'thread/resume']);
});

test('an empty owner profile leaves bootstrap and the first primary slot untouched by a private topic', async t => {
  const f = await fixture(t);
  await f.change(state => {
    for (const key of ['ccSessionId', 'lastCcUsage', 'parkedCcSessions', 'pendingCcSessionStarts']) delete state[key];
  });
  assert.equal((await f.turn(22, 'independent first turn')).text, 'empty');
  const state = await f.read();
  assert.equal(state.codexBootstrap, undefined);
  assert.equal(state.ccSessionId, undefined);
  assert.equal(state.pendingCcSessionStarts, undefined);
  assert.equal(state.sessionHistory, undefined);
  assert.equal((await loadStore(f.env)).sessions.codex, f.stale);
});

test('topic status shows only the resumable native ID without reserving or updating state', async t => {
  const f = await fixture(t);
  await f.turn(22, 'in this project');
  const { state, file } = await loadState(f.env);
  const before = await fs.readFile(file, 'utf8'), snapshot = structuredClone(state);
  const address = { chatId: 42, threadId: 22 };
  const id = state.privateTopics.topics[22].codexSession.sessionId;
  assert.equal(await readPrivateTopicSessionId(state, address, f.env), id);
  for (const changed of [{ ...state, extAuthBypass: undefined }, { ...state, activeProject: undefined },
    { ...state, activeProject: 'missing' }]) {
    assert.equal(await readPrivateTopicSessionId(changed, address, f.env), id);
  }
  for (const changed of [{ ...state, ccSessionId: id }, { ...state, privateTopicPilot: false }]) {
    assert.equal(await readPrivateTopicSessionId(changed, address, f.env), undefined);
  }
  assert.equal(await readPrivateTopicSessionId(state, address, { ...f.env, CODEX_HOME: 'another-profile' }), undefined);
  assert.equal(await readPrivateTopicSessionId(state, address, { ...f.env, JARVIS_CC_ONLY: '1' }), undefined);
  assert.equal(await readPrivateTopicSessionId(state, { chatId: 42, threadId: 11 }, f.env), f.session);
  await fs.rename(f.env.CODEX_HOME, path.join(f.home, 'previous-profile'));
  assert.equal(await readPrivateTopicSessionId(state, address, f.env), undefined);
  assert.deepEqual(state, snapshot);
  assert.equal(await fs.readFile(file, 'utf8'), before);
});
