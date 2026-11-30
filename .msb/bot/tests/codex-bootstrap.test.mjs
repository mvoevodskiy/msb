/**
 * Old first introduction through the actual Telegram queue and Codex shim.
 * All files and simulated CLI events are local to a temporary owner workspace.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixture } from './helpers/menu-fixture.mjs';
import { loadState, saveState } from '../src/state.mjs';
import { runAgentTurn } from '../src/agent/turn.mjs';
import { createIntroPendingJournal } from '../src/agent/intro-pending.mjs';
import { createAttachmentAlbums } from '../src/telegram/attachments.mjs';

const ordinary = '0199a213-81c0-7800-8aa1-bbab2a035a53';
const introduction = '0299a213-81c0-7800-8aa1-bbab2a035a53';
const freshOrdinary = '0399a213-81c0-7800-8aa1-bbab2a035a53';
const greeting = 'Меня только что подключили к твоему серверу. Давай настроюсь — как тебя зовут и чем занимаешься?';
const hub = /^Готов\. Пиши задачу или выбери действие\./;
const scope = '42:42:0';
const shippedSeed = fileURLToPath(new URL('../../../bootstrap/workspace-seed/', import.meta.url));

async function waitFor(check) {
  const until = Date.now() + 5000;
  while (!(await check())) {
    if (Date.now() > until) throw new Error('No bootstrap fixture result');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test('cold Codex /start greets only before the old workspace readiness signals', async t => {
  const f = await fixture(t);
  const { state } = await loadState();
  const before = { ...state, ccSessionId: undefined };
  await saveState(before);
  await f.message('/start');
  assert.equal(f.messages.at(-1), greeting);
  assert.equal(f.messageOptions.at(-1)?.reply_markup, undefined);

  for (const relative of ['.iia-bootstrapped', 'SOUL.md', 'memory/some-note.md', 'knowledge/summary.md']) {
    const file = path.join(f.workspace, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, 'fixture already configured');
    await f.message('/start');
    assert.match(f.messages.at(-1), hub);
    await fs.unlink(file);
  }
  await fs.mkdir(path.join(f.workspace, 'memory'), { recursive: true });
  await fs.writeFile(path.join(f.workspace, 'memory/.gitkeep'), '');
  await f.message('/start');
  assert.match(f.messages.at(-1), hub, 'without the exact shipped identity even .gitkeep retains old readiness');
  const after = (await loadState()).state;
  assert.equal(after.ccSessionId, before.ccSessionId);
  assert.equal(after.extAuthBypass, 'codex');
});

test('an explicitly selected Codex still greets under the stock MSB flag', async t => {
  const f = await fixture(t);
  await saveState({ ...(await loadState()).state, ccSessionId: undefined });
  process.env.MSB_CC_ONLY = '1';
  delete process.env.JARVIS_CC_ONLY;
  await f.message('/start');
  assert.equal(f.messages.at(-1), greeting);
  process.env.JARVIS_CC_ONLY = '1';
  await f.message('/start');
  assert.match(f.messages.at(-1), hub);
});

test('a seeded workspace does not introduce Claude or OpenClaw as Codex', async t => {
  const f = await fixture(t);
  await fs.cp(shippedSeed, f.workspace, { recursive: true });
  process.env.MSB_CC_ONLY = '1';
  for (const state of [
    { engine: 'cc', authMode: 'subscription', hasSubscriptionAuth: true },
    { engine: 'oc' },
  ]) {
    await saveState(state);
    await f.message('/start');
    assert.match(f.messages.at(-1), hub);
    assert.equal((await loadState()).state.codexBootstrap, undefined);
  }
});

test('the exact shipped seed is not a completed identity; real owner files still are', async t => {
  const f = await fixture(t);
  await saveState({ ...(await loadState()).state, ccSessionId: undefined });
  delete process.env.MSB_CC_ONLY;
  await fs.cp(shippedSeed, f.workspace, { recursive: true });
  const soul = path.join(f.workspace, 'SOUL.md');
  const original = await fs.readFile(soul);
  await f.message('/start');
  assert.equal(f.messages.at(-1), greeting, 'the actual SOUL and empty memory/.gitkeep are only seed');
  assert.deepEqual(await fs.readFile(soul), original);

  await fs.writeFile(path.join(f.workspace, 'memory', 'owner-note.md'), 'Owner memory');
  await f.message('/start');
  assert.match(f.messages.at(-1), hub, 'real memory still means configured');
  await fs.unlink(path.join(f.workspace, 'memory', 'owner-note.md'));
  const personalised = Buffer.from(original);
  personalised[0] = personalised[0] === 35 ? 33 : 35;
  await fs.writeFile(soul, personalised); // Same size: identity must be distinguished by bytes, not length.
  await f.message('/start');
  assert.match(f.messages.at(-1), hub, 'a modified identity is never treated as seed');
  assert.deepEqual(await fs.readFile(soul), personalised);
  await fs.writeFile(soul, original);
  await fs.writeFile(path.join(f.workspace, 'memory', '.gitkeep'), 'Owner data');
  await f.message('/start');
  assert.match(f.messages.at(-1), hub, 'a non-empty placeholder is treated as owner memory');
  await fs.writeFile(path.join(f.workspace, 'memory', '.gitkeep'), '');
  await fs.unlink(soul);
  await fs.symlink(path.join(shippedSeed, 'SOUL.md'), soul);
  await f.message('/start');
  assert.match(f.messages.at(-1), hub, 'a user-owned identity symlink retains old readiness');
});

test('a seeded workspace with a pre-existing owner profile is not reintroduced', async t => {
  const f = await fixture(t);
  await saveState({ ...(await loadState()).state, ccSessionId: undefined });
  await fs.cp(shippedSeed, f.workspace, { recursive: true });
  await fs.writeFile(path.join(f.workspace, 'USER.md'), 'Existing owner profile');
  await f.message('/start');
  assert.match(f.messages.at(-1), hub);
  assert.equal(await fs.readFile(path.join(f.workspace, 'USER.md'), 'utf8'), 'Existing owner profile');
  await fs.unlink(path.join(f.workspace, 'USER.md'));
  await fs.writeFile(path.join(f.workspace, 'MEMORY.md'), 'Existing owner memory');
  await f.message('/start');
  assert.match(f.messages.at(-1), hub);
  assert.equal(await fs.readFile(path.join(f.workspace, 'MEMORY.md'), 'utf8'), 'Existing owner memory');
});

test('unreadable identity or placeholder fails closed as an existing profile', async t => {
  const f = await fixture(t);
  await saveState({ ...(await loadState()).state, ccSessionId: undefined });
  await fs.cp(shippedSeed, f.workspace, { recursive: true });
  const soul = path.join(f.workspace, 'SOUL.md');
  const placeholder = path.join(f.workspace, 'memory/.gitkeep');
  const read = fs.readFile, lstat = fs.lstat;
  let denied = soul;
  t.mock.method(fs, 'readFile', async (file, ...args) => {
    if (file === denied) throw Object.assign(new Error('fixture denied'), { code: 'EACCES' });
    return read(file, ...args);
  });
  t.mock.method(fs, 'lstat', async (file, ...args) => {
    if (file === placeholder && file === denied) throw Object.assign(new Error('fixture denied'), { code: 'EACCES' });
    return lstat(file, ...args);
  });
  await f.message('/start');
  assert.match(f.messages.at(-1), hub);
  denied = placeholder;
  await f.message('/start');
  assert.match(f.messages.at(-1), hub);
});

async function nativeFixture(t, { ordinarySession = false, seed = false } = {}) {
  const f = await fixture(t, runAgentTurn);
  if (seed) await fs.cp(shippedSeed, f.workspace, { recursive: true });
  const { state } = await loadState();
  const project = path.join(f.home, 'projects', 'alpha');
  const profile = path.join(project, 'native-profile');
  const bin = path.join(f.home, 'bin');
  const trace = path.join(f.home, 'codex-bootstrap-trace.jsonl');
  const started = path.join(f.home, 'codex-bootstrap-started');
  const holdSummary = path.join(f.home, 'codex-bootstrap-hold-summary');
  const failSummary = path.join(f.home, 'codex-bootstrap-fail-summary');
  const release = path.join(f.home, 'codex-bootstrap-release');
  const resume = 'ext:codex:' + ordinary;
  await fs.mkdir(profile, { recursive: true });
  await fs.mkdir(bin, { recursive: true });
  await fs.writeFile(path.join(profile, 'auth.json'), '{"tokens":{"access_token":"local-test-token"}}');
  const config = 'model = "gpt-5.4-mini"\nmodel_provider = "fixture"\n';
  await fs.writeFile(path.join(profile, 'config.toml'), config);
  await saveState({ ...state, ccSessionId: ordinarySession ? resume : undefined, activeProject: 'alpha',
    lastCcUsage: ordinarySession ? { sessionId: resume, contextTokens: 4 } : undefined });
  const providers = JSON.parse(await fs.readFile(f.storeFile, 'utf8'));
  await fs.writeFile(f.storeFile, JSON.stringify({ ...providers, sessions: { codex: ordinary } }));
  process.env.CODEX_HOME = 'native-profile';
  const shim = fileURLToPath(new URL('../../../overlay/bot/ext/shim/bin/', import.meta.url));
  process.env.PATH = [shim, bin, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter);
  const fake = '#!' + process.execPath + '\n' + [
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    'const send = frame => console.log(JSON.stringify(frame));',
    'function record(kind, prompt, resumed) {',
    '  fs.appendFileSync(' + JSON.stringify(trace) + ', JSON.stringify({kind,cwd:process.cwd(),',
    '    profile:path.resolve(process.env.CODEX_HOME),prompt,resumed}) + "\\n");',
    '}',
    'async function fixtureReply(prompt, inputClosed = () => false) {',
    '  if (prompt.includes("fixture identity before stop")) {',
    '    fs.appendFileSync("SOUL.md", "\\n# Fixture interrupted identity\\n");',
    '    fs.writeFileSync(' + JSON.stringify(started) + ', "identity written");',
    '    return null;',
    '  }',
    '  if (prompt.includes("fixture wait for stop")) {',
    '    fs.writeFileSync(' + JSON.stringify(started) + ', "started");',
    '    return null;',
    '  }',
    '  if (prompt.includes("fixture wait for clear") || prompt.includes("fixture wait for release")) {',
    '    fs.writeFileSync(' + JSON.stringify(started) + ', "started");',
    '    while (!inputClosed() && !fs.existsSync(' + JSON.stringify(release) + ')) await new Promise(r => setTimeout(r, 10));',
    '    if (inputClosed()) return null;',
    '  }',
    '  if (prompt.includes("fixture record owner")) {',
    '    fs.writeFileSync("USER.md", "# Fixture owner\\n");',
    '    fs.mkdirSync("memory", {recursive:true}); fs.mkdirSync("knowledge", {recursive:true});',
    '    fs.writeFileSync("memory/intro-note.md", "Fixture memory\\n");',
    '    fs.writeFileSync("knowledge/intro-note.md", "Fixture knowledge\\n");',
    '  }',
    '  const finished = prompt.includes("fixture finish the introduction");',
    '  if (finished) {',
    '    fs.appendFileSync("SOUL.md", "\\n# Fixture identity\\n");',
    '    if (!fs.existsSync("USER.md")) fs.writeFileSync("USER.md", "# Fixture owner\\n");',
    '  }',
    '  return finished ? "fixture finished" : "fixture native reply";',
    '}',
    'const argv = process.argv.slice(2);',
    'if (argv[0] === "app-server" || argv.at(-1) === "app-server") {',
    '  let initialized = false, inputClosed = false, resumed = null, threadId;',
    '  const turnId = "fixture-bootstrap-turn";',
    '  const input = require("node:readline").createInterface({input:process.stdin});',
    '  input.on("close", () => { inputClosed = true; });',
    '  input.on("line", async line => {',
    '    const {id,method,params} = JSON.parse(line);',
    '    if (method === "initialize") return send({id,result:{}});',
    '    if (method === "initialized") { initialized = true; return; }',
    '    if (!initialized) process.exit(7);',
    '    if (method === "config/read") return send({id,result:{config:{mcp_servers:{}}}});',
    '    if (method === "thread/start" || method === "thread/resume") {',
    '      if (params.cwd !== process.cwd()) process.exit(8);',
    '      resumed = method === "thread/resume" ? params.threadId : null;',
    '      threadId = resumed || ' + JSON.stringify(freshOrdinary) + ';',
    '      return send({id,result:{thread:{id:threadId}}});',
    '    }',
    '    if (method !== "turn/start" || !threadId || params.threadId !== threadId) process.exit(9);',
    '    const prompt = params.input.map(item => item.text).join("");',
    '    record("codex-app-turn", prompt, resumed);',
    '    send({id,result:{turn:{id:turnId}}});',
    '    const text = await fixtureReply(prompt, () => inputClosed);',
    '    if (text === null) return;',
    '    send({method:"item/completed",params:{threadId,turnId,item:{id:"fixture-reply",type:"agentMessage",text}}});',
    '    const total = {inputTokens:8,outputTokens:2,cachedInputTokens:0,cacheWriteInputTokens:0,reasoningOutputTokens:0};',
    '    send({method:"thread/tokenUsage/updated",params:{threadId,turnId,tokenUsage:{total}}});',
    '    send({method:"turn/completed",params:{threadId,turn:{id:turnId,status:"completed"}}});',
    '  });',
    '} else {',
    '  (async () => {',
    '    const chunks = [];',
    '    for await (const data of process.stdin) chunks.push(data);',
    '    const prompt = Buffer.concat(chunks).toString("utf8");',
    '    const resumed = argv.includes("resume") ? argv[argv.indexOf("resume") + 1] : null;',
    '    record("codex-exec", prompt, resumed);',
    '    send({type:"thread.started",thread_id:resumed || ' + JSON.stringify(introduction) + '});',
    '    if (prompt.includes("fixture identity before failure")) {',
    '      fs.appendFileSync("SOUL.md", "\\n# Fixture interrupted identity\\n");',
    '      return send({type:"turn.failed",error:{message:"synthetic introduction failure"}});',
    '    }',
    '    let text;',
    '    if (prompt.includes("Верни только один JSON-объект строго вида")) {',
    '      if (fs.existsSync(' + JSON.stringify(failSummary) + ')) {',
    '        return send({type:"turn.failed",error:{message:"synthetic summary failure"}});',
    '      }',
    '      if (fs.existsSync(' + JSON.stringify(holdSummary) + ')) {',
    '        fs.writeFileSync(' + JSON.stringify(started) + ', "summary started");',
    '        while (fs.existsSync(' + JSON.stringify(holdSummary) + ')) await new Promise(r => setTimeout(r, 10));',
    '      }',
    '      text = JSON.stringify({version:1,save:false,user:[],memory:[]});',
    '    } else {',
    '      text = await fixtureReply(prompt);',
    '      if (text === null) { setInterval(() => {}, 1000); return; }',
    '    }',
    '    send({type:"item.completed",item:{type:"agent_message",text}});',
    '    send({type:"turn.completed",usage:{input_tokens:8,output_tokens:2}});',
    '  })();',
    '}',
  ].join('\n');
  await fs.writeFile(path.join(bin, 'codex'), fake, { mode: 0o700 });
  const calls = async () => (await fs.readFile(trace, 'utf8')).trim().split('\n').map(JSON.parse);
  return { ...f, profile, project, resume, started, holdSummary, failSummary, release, calls, config };
}

test('first Codex input creates a missing base workspace before resolving its cwd', async t => {
  const f = await nativeFixture(t);
  await saveState({ ...(await loadState()).state, activeProject: undefined });
  process.env.CODEX_HOME = f.profile;
  await fs.rmdir(f.workspace);
  await f.message('/start');
  assert.equal(f.messages.at(-1), greeting);
  await assert.rejects(fs.stat(f.workspace), { code: 'ENOENT' });

  const prompt = 'fixture first answer without a workspace';
  await f.message(prompt);
  await waitFor(() => f.messages.some(text => text.includes('fixture native reply') || text.includes('ENOENT')));
  assert.equal(f.messages.some(text => text.includes('ENOENT')), false, 'first input must reach the existing workspace initializer');
  const calls = await f.calls();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].kind, 'codex-exec');
  assert.equal(calls[0].resumed, null);
  assert.equal(calls[0].cwd, await fs.realpath(f.workspace));
  assert.equal(calls[0].profile, await fs.realpath(f.profile));
  assert.equal(calls[0].prompt.split(prompt).length - 1, 1);
  assert.match(calls[0].prompt, /первую настройку с новым владельцем/);
  const state = (await loadState()).state;
  assert.equal(state.codexBootstrap[scope].turns, 1);
  assert.equal(state.codexBootstrap[scope].sessionId, 'ext:codex:' + introduction);
  assert.equal(state.ccSessionId, undefined);
  assert.equal(await fs.readFile(path.join(f.profile, 'config.toml'), 'utf8'), f.config);
  await f.message('/start');
  assert.equal(f.messages.at(-1), greeting);
});

test('an existing introduction does not recreate its disappeared workspace or launch again', async t => {
  const f = await nativeFixture(t);
  await saveState({ ...(await loadState()).state, activeProject: undefined });
  process.env.CODEX_HOME = f.profile;
  await f.message('fixture first existing workspace');
  await waitFor(() => f.messages.some(text => text.includes('fixture native reply')));
  const before = (await loadState()).state.codexBootstrap[scope];
  assert.equal(before.turns, 1);
  assert.equal((await f.calls()).length, 1);
  await fs.rename(f.workspace, path.join(f.home, 'preserved-old-workspace'));

  await f.message('fixture followup after workspace disappeared');
  await waitFor(() => f.messages.some(text => text.includes('ENOENT')));
  await assert.rejects(fs.stat(f.workspace), { code: 'ENOENT' });
  const state = (await loadState()).state;
  assert.deepEqual(state.codexBootstrap[scope], before);
  assert.equal(state.ccSessionId, undefined);
  assert.equal((await f.calls()).length, 1);
});

for (const interruption of ['stop', 'failure']) {
  test(`a seeded introduction keeps finalization after ${interruption} following an identity write`, async t => {
    const f = await nativeFixture(t, { seed: true });
    const soul = path.join(f.workspace, 'SOUL.md');
    const original = await fs.readFile(soul, 'utf8');
    const prompt = `fixture identity before ${interruption}`;
    await f.message('/start');
    assert.equal(f.messages.at(-1), greeting);
    await f.message(prompt);
    if (interruption === 'stop') {
      await waitFor(() => fs.access(f.started).then(() => true, () => false));
      await f.message('/stop');
      await waitFor(() => f.edits.some(text => text.includes('Моя остановочка')));
    } else {
      await waitFor(() => f.messages.some(text => text.includes('synthetic introduction failure')));
    }
    const partial = await fs.readFile(soul, 'utf8');
    assert.ok(partial.startsWith(original));
    assert.match(partial, /Fixture interrupted identity/);
    const state = (await loadState()).state;
    assert.equal(state.codexBootstrap[scope].finish, undefined);
    assert.equal(state.ccSessionId, undefined);
    assert.equal(state.codexServiceSetup, undefined);
    await assert.rejects(fs.stat(path.join(f.workspace, '.iia-bootstrapped')), { code: 'ENOENT' });

    await f.message('/start');
    assert.equal(f.messages.at(-1), greeting, 'a partial identity is not completed introduction');
    assert.equal((await f.calls()).length, 1, '/start does not replay the interrupted model call');
    await f.message('fixture resume introduction');
    await waitFor(async () => (await loadState()).state.servicesSetupShown === true);
    const calls = await f.calls();
    assert.deepEqual(calls.map(call => call.kind), ['codex-exec', 'codex-exec', 'codex-exec']);
    assert.deepEqual(calls.map(call => call.resumed), [null, null, introduction]);
    assert.equal(calls.filter(call => call.prompt.includes(prompt)).length, 1);
    assert.match(calls[1].prompt, /fixture resume introduction/);
    assert.match(calls[1].prompt, /первую настройку с новым владельцем/);
    assert.match(calls[2].prompt, /Верни только один JSON-объект строго вида/);
    assert.equal(await fs.readFile(soul, 'utf8'), partial, 'completion preserves the partially written owner file');
    assert.equal((await loadState()).state.codexBootstrap, undefined);
    await fs.stat(path.join(f.workspace, '.iia-bootstrapped'));
    assert.equal(f.messages.filter(text => text.startsWith('<b>Какие сервисы подключить?</b>')).length, 1);
    await f.message('/start');
    assert.match(f.messages.at(-1), hub);
  });
}

test('start keeps the introduction open while its private summary is pending', async t => {
  const f = await nativeFixture(t, { seed: true });
  await fs.writeFile(f.holdSummary, 'hold');
  await f.message('fixture finish the introduction');
  await waitFor(() => fs.readFile(f.started, 'utf8').then(text => text === 'summary started', () => false));
  assert.equal((await loadState()).state.codexBootstrap[scope].finish, 'profile');
  await assert.rejects(fs.stat(path.join(f.workspace, '.iia-bootstrapped')), { code: 'ENOENT' });
  await f.message('/start');
  assert.equal(f.messages.at(-1), greeting);
  assert.equal((await f.calls()).length, 2, '/start does not start a second summary');
  await fs.unlink(f.holdSummary);
  await waitFor(async () => (await loadState()).state.servicesSetupShown === true);
  assert.equal((await f.calls()).length, 2);
  await f.message('/start');
  assert.match(f.messages.at(-1), hub);
});

test('the shipped seed and stock flag permit multiple Codex introduction turns without losing the identity', async t => {
  const f = await nativeFixture(t, { seed: true });
  process.env.MSB_CC_ONLY = '1';
  delete process.env.JARVIS_CC_ONLY;
  const soul = path.join(f.workspace, 'SOUL.md');
  const original = await fs.readFile(soul, 'utf8');
  await f.message('/start');
  assert.equal(f.messages.at(-1), greeting);

  const first = await runAgentTurn({ prompt: 'fixture record owner', bootstrapScope: scope });
  assert.equal(first.bootstrap, true);
  assert.equal(first.bootstrapComplete, false);
  assert.equal(await fs.readFile(soul, 'utf8'), original);
  assert.equal(await fs.readFile(path.join(f.workspace, 'USER.md'), 'utf8'), '# Fixture owner\n');
  assert.equal(await fs.readFile(path.join(f.workspace, 'memory/intro-note.md'), 'utf8'), 'Fixture memory\n');
  assert.equal(await fs.readFile(path.join(f.workspace, 'knowledge/intro-note.md'), 'utf8'), 'Fixture knowledge\n');
  await f.message('/start');
  assert.equal(f.messages.at(-1), greeting, 'owner notes written during introduction do not end it');

  const second = await runAgentTurn({ prompt: 'fixture keep introducing', bootstrapScope: scope });
  assert.equal(second.bootstrap, true);
  assert.equal(second.bootstrapComplete, false);
  assert.equal(await fs.readFile(soul, 'utf8'), original);
  const final = await runAgentTurn({ prompt: 'fixture finish the introduction', bootstrapScope: scope });
  assert.equal(final.bootstrapComplete, true);
  assert.ok((await fs.readFile(soul, 'utf8')).startsWith(original), 'preserve all original seed rules');
  assert.equal(await fs.readFile(path.join(f.workspace, 'USER.md'), 'utf8'), '# Fixture owner\n');
  await fs.stat(path.join(f.workspace, '.iia-bootstrapped'));
  const prior = f.messages.length;
  await f.message('/start');
  assert.ok(f.messages.slice(prior).some(text => hub.test(text)), 'the completed workspace opens the hub');
  assert.deepEqual((await f.calls()).map(row => row.resumed), [null, introduction, introduction, introduction]);
});

test('the attempt limit does not overwrite the shipped identity or existing owner notes', async t => {
  const f = await nativeFixture(t, { seed: true });
  process.env.MSB_CC_ONLY = '1';
  const soul = path.join(f.workspace, 'SOUL.md');
  const original = await fs.readFile(soul);
  await fs.writeFile(path.join(f.workspace, 'USER.md'), 'Owner note during introduction');
  await saveState({ ...(await loadState()).state, codexBootstrap: { [scope]: {
    workspace: f.workspace, profileDir: f.profile, turns: 8, sessionId: 'ext:codex:' + introduction,
  } } });
  const result = await runAgentTurn({ prompt: 'fixture attempt limit', bootstrapScope: scope });
  assert.equal(result.bootstrapComplete, true);
  assert.deepEqual(await fs.readFile(soul), original);
  assert.equal(await fs.readFile(path.join(f.workspace, 'USER.md'), 'utf8'), 'Owner note during introduction');
  const calls = await f.calls();
  assert.equal(calls.length, 2, 'summary once, then the original user input once');
  assert.match(calls[1].prompt, /fixture attempt limit/);
  assert.equal(result.ok, true);
  assert.equal(result.bootstrap, undefined);
  await fs.stat(path.join(f.workspace, '.iia-bootstrapped'));
});

test('owner notes from an interrupted seeded introduction are not attributed to a different Codex profile', async t => {
  const f = await nativeFixture(t, { seed: true });
  process.env.MSB_CC_ONLY = '1';
  const first = await runAgentTurn({ prompt: 'fixture record owner', bootstrapScope: scope });
  assert.equal(first.bootstrap, true);
  await fs.mkdir(path.join(f.home, 'projects', 'beta', 'native-profile'), { recursive: true });
  await saveState({ ...(await loadState()).state, activeProject: 'beta' });
  await f.message('/start');
  assert.match(f.messages.at(-1), hub);
  assert.equal(await fs.readFile(path.join(f.workspace, 'USER.md'), 'utf8'), '# Fixture owner\n');
  assert.equal((await f.calls()).length, 1);
});

test('Codex uses a separate introduction session in the base directory and resumes normal work afterward', async t => {
  const f = await nativeFixture(t);
  const store = await fs.readFile(f.storeFile, 'utf8');
  const firstScope = (await loadState()).state;
  const first = await runAgentTurn({ prompt: 'fixture introduction first answer', bootstrapScope: scope });
  assert.equal(first.ok, true);
  assert.equal(first.bootstrap, true);
  const afterFirst = (await loadState()).state;
  assert.equal(afterFirst.ccSessionId, firstScope.ccSessionId);
  assert.deepEqual(afterFirst.lastCcUsage, firstScope.lastCcUsage);
  assert.deepEqual(afterFirst.sessionHistory, firstScope.sessionHistory);
  const usage = { sessionId: f.resume, contextTokens: 4 };
  await saveState({ ...afterFirst, ccSessionId: f.resume, lastCcUsage: usage });

  const finish = await runAgentTurn({ prompt: 'fixture finish the introduction', bootstrapScope: scope });
  assert.equal(finish.ok, true);
  assert.equal(finish.bootstrap, true);
  assert.equal(finish.bootstrapComplete, true);
  const afterFinish = (await loadState()).state;
  assert.equal(afterFinish.ccSessionId, f.resume);
  assert.deepEqual(afterFinish.lastCcUsage, usage);
  assert.equal(await fs.readFile(f.storeFile, 'utf8'), store);
  assert.equal(await fs.readFile(path.join(f.profile, 'config.toml'), 'utf8'), f.config);
  assert.match(await fs.readFile(path.join(f.workspace, 'SOUL.md'), 'utf8'), /Fixture identity/);
  await fs.stat(path.join(f.workspace, '.iia-bootstrapped'));
  await fs.stat(path.join(f.workspace, 'MEMORY.md'));
  await fs.stat(path.join(f.workspace, 'knowledge'));

  const ordinaryTurn = await runAgentTurn({ prompt: 'fixture ordinary task', bootstrapScope: scope });
  assert.equal(ordinaryTurn.ok, true);
  assert.equal(ordinaryTurn.bootstrap, undefined);
  const [firstCall, finishCall, summaryCall, regular] = await f.calls();
  assert.deepEqual([firstCall.resumed, finishCall.resumed, summaryCall.resumed, regular.resumed], [null, introduction, introduction, ordinary]);
  assert.equal(firstCall.cwd, await fs.realpath(f.workspace));
  assert.equal(finishCall.cwd, firstCall.cwd);
  assert.equal(regular.cwd, await fs.realpath(f.project));
  assert.equal(await fs.realpath(firstCall.profile), await fs.realpath(f.profile));
  assert.match(firstCall.prompt, /первую настройку|знакомство/i);
  assert.doesNotMatch(regular.prompt, /первую настройку с новым/i);
});

test('Codex introduction goes through Telegram /stop without replacing its ordinary session', async t => {
  const f = await nativeFixture(t);
  const store = await fs.readFile(f.storeFile, 'utf8');
  await f.message('fixture wait for stop');
  await waitFor(() => fs.access(f.started).then(() => true, () => false));
  await waitFor(async () => (await loadState()).state.codexUsageSessions?.includes('ext:codex:' + introduction));
  await saveState({ ...(await loadState()).state, ccSessionId: f.resume });
  await f.message('/stop');
  await waitFor(() => f.edits.some(text => text.includes('Моя остановочка')));
  assert.equal((await loadState()).state.ccSessionId, f.resume);
  assert.equal(await fs.readFile(f.storeFile, 'utf8'), store);
  const [request] = await f.calls();
  assert.equal(request.resumed, null);
  assert.equal(request.cwd, await fs.realpath(f.workspace));
  assert.match(request.prompt, /первую настройку|знакомство/i);
});


test('the attempt cap completes the workspace and hands off the ninth input without overwriting owner files', async t => {
  const f = await nativeFixture(t);
  const { state } = await loadState();
  await fs.writeFile(path.join(f.workspace, 'USER.md'), 'Owner file already present');
  await fs.writeFile(path.join(f.workspace, 'CLAUDE.md'), 'Rules already present');
  await saveState({ ...state, codexBootstrap: { [scope]: {
    workspace: f.workspace, profileDir: f.profile, turns: 8, sessionId: 'ext:codex:' + introduction,
  } } });
  const output = await runAgentTurn({ prompt: 'fixture ninth answer', bootstrapScope: scope });
  assert.equal(output.ok, true);
  assert.equal(output.bootstrap, undefined);
  const calls = await f.calls();
  assert.equal(calls.length, 2);
  assert.equal((calls[1].prompt.match(/fixture ninth answer/g) || []).length, 1);
  assert.equal(calls[1].cwd, await fs.realpath(f.project));
  assert.equal(await fs.readFile(path.join(f.workspace, 'USER.md'), 'utf8'), 'Owner file already present');
  assert.equal(await fs.readFile(path.join(f.workspace, 'CLAUDE.md'), 'utf8'), 'Rules already present');
  await fs.stat(path.join(f.workspace, 'SOUL.md'));
  await fs.stat(path.join(f.workspace, '.iia-bootstrapped'));
  // A different project starts an ordinary turn rather than resuming the introduction.
  assert.equal(calls[1].resumed, null);
});

test('a failed defaults write can be retried without another native introduction turn', async t => {
  const f = await nativeFixture(t);
  const store = await fs.readFile(f.storeFile, 'utf8');
  const link = fs.link;
  let injected = false;
  t.mock.method(fs, 'link', async (source, target) => {
    if (!injected && target === path.join(f.workspace, 'MEMORY.md')) {
      injected = true;
      throw Object.assign(new Error('fixture interrupted defaults publication'), { code: 'EACCES' });
    }
    return link(source, target);
  });
  await assert.rejects(runAgentTurn({ prompt: 'fixture finish the introduction', bootstrapScope: scope }),
    /Не удалось завершить знакомство/);
  assert.equal(injected, true);
  await assert.rejects(fs.stat(path.join(f.workspace, '.iia-bootstrapped')), { code: 'ENOENT' });
  assert.equal((await loadState()).state.codexBootstrap[scope].finish, 'profile');
  await f.message('/start');
  assert.equal(f.messages.at(-1), greeting, 'a failed publication must not expose the ready hub');
  const output = await runAgentTurn({ prompt: 'fixture retry defaults', bootstrapScope: scope });
  assert.equal(output.bootstrapComplete, true);
  assert.equal(output.ok, true);
  assert.equal((await f.calls()).length, 3);
  assert.match((await f.calls())[2].prompt, /fixture retry defaults/);
  await fs.stat(path.join(f.workspace, 'MEMORY.md'));
  await fs.stat(path.join(f.workspace, '.iia-bootstrapped'));
});

test('newtask leaves the introduction resume available, and clear fences a late reply', async t => {
  const f = await nativeFixture(t);
  await runAgentTurn({ prompt: 'fixture first answer', bootstrapScope: scope });
  await f.message('/newtask');
  let state = (await loadState()).state;
  assert.equal(state.ccSessionId, undefined);
  assert.equal(state.codexBootstrap[scope].sessionId, 'ext:codex:' + introduction);

  await f.message('fixture wait for clear');
  await waitFor(() => fs.access(f.started).then(() => true, () => false));
  await f.message('/clear');
  await fs.writeFile(f.release, 'release');
  await waitFor(() => f.messages.some(text => text.includes('Контекст знакомства изменился.')));
  state = (await loadState()).state;
  assert.equal(state.codexBootstrap, undefined);
  assert.equal(state.ccSessionId, undefined);
  assert.equal((await f.calls())[1].resumed, introduction);
});

test('a scheduled Codex turn keeps its normal session and project even on a cold workspace', async t => {
  const f = await nativeFixture(t);
  const output = await runAgentTurn({ prompt: 'fixture scheduled task', isAutoTurn: true, bootstrapScope: scope });
  assert.equal(output.ok, true);
  assert.equal(output.bootstrap, undefined);
  const [request] = await f.calls();
  assert.equal(request.cwd, await fs.realpath(f.project));
  assert.equal(request.resumed, null);
  assert.equal((await loadState()).state.codexBootstrap, undefined);
});


test('existing open-core Codex conversations bypass introduction even after reset in an empty workspace', async t => {
  const f = await nativeFixture(t, { ordinarySession: true });
  await f.message('/start');
  assert.match(f.messages.at(-1), hub);
  const first = await runAgentTurn({ prompt: 'fixture previously configured', bootstrapScope: scope });
  assert.equal(first.bootstrap, undefined);
  await f.message('/newtask');
  const afterReset = await runAgentTurn({ prompt: 'fixture after ordinary reset', bootstrapScope: scope });
  assert.equal(afterReset.bootstrap, undefined);
  assert.deepEqual((await f.calls()).map(call => call.resumed), [ordinary, null]);
  assert.equal((await loadState()).state.codexBootstrap, undefined);
});

test('Telegram delivers the introduction, offers services once, and then opens the ready hub', async t => {
  const f = await nativeFixture(t);
  await f.message('fixture finish the introduction');
  await waitFor(() => f.messages.some(text => text.includes('fixture finished')));
  const introductionReply = f.messages.find(text => text.includes('fixture finished'));
  assert.doesNotMatch(introductionReply, /⏱|blockquote/);
  assert.equal(introductionReply, 'fixture finished');
  await waitFor(async () => (await loadState()).state.servicesSetupShown === true);
  const card = f.messages.findIndex(text => text.startsWith('<b>Какие сервисы подключить?</b>'));
  assert.ok(card >= 0);
  assert.equal(f.messageOptions[card].reply_markup.inline_keyboard.at(-1)[0].callback_data, 'svc_setup:skip');
  await f.message('/start');
  assert.match(f.messages.at(-1), hub);
  assert.equal(f.messages.filter(text => text.startsWith('<b>Какие сервисы подключить?</b>')).length, 1);
});

async function prepareNinth(f) {
  const { state } = await loadState();
  await saveState({ ...state, codexBootstrap: { [scope]: {
    workspace: f.workspace, profileDir: f.profile, turns: 8, sessionId: 'ext:codex:' + introduction,
  } } });
}

async function enablePrivateTopicAliases() {
  const { state } = await loadState();
  await saveState({ ...state, chatId: 42, userId: 42, privateTopicPilot: true,
    privateTopics: { chatId: 42, primaryThreadId: 101, topics: {
      101: { name: 'Primary', primary: true }, 102: { name: 'Second' },
    } } });
}

function sendPrivateText(f, text, threadId) {
  return f.bot.handleUpdate({ message: { message_id: 3041, text, chat: { id: 42, type: 'private' },
    from: { id: 42 }, ...(threadId ? { message_thread_id: threadId, is_topic_message: true } : {}) } });
}

async function assertOrdinaryAndCard(f, distinctive) {
  await waitFor(() => f.messages.some(text => text.includes('fixture native reply')));
  await waitFor(async () => (await loadState()).state.servicesSetupShown === true);
  const calls = await f.calls();
  assert.equal(calls.length, 2, 'one private summary and one ordinary execution');
  assert.deepEqual(calls.map(call => call.kind), ['codex-exec', 'codex-app-turn']);
  assert.match(calls[0].prompt, /Верни только один JSON-объект строго вида/);
  assert.equal(calls[0].resumed, introduction);
  assert.ok(calls[1].prompt.includes(distinctive), 'the prepared ninth input reached the real native CLI path');
  assert.equal(calls[1].prompt.split(distinctive).length - 1, 1, 'input appears once');
  assert.equal(calls[1].cwd, await fs.realpath(f.project));
  assert.equal(calls[1].profile, await fs.realpath(f.profile));
  assert.equal(calls[1].resumed, null, 'the introduction cwd must not be resumed in a different project');
  const output = f.messages.find(text => text.includes('fixture native reply'));
  assert.match(output, /<blockquote>⏱/);
  assert.equal(f.messages.filter(text => text.startsWith('<b>Какие сервисы подключить?</b>')).length, 1);
  await f.message('/start');
  assert.equal(f.messages.filter(text => text.startsWith('<b>Какие сервисы подключить?</b>')).length, 1);
}

test('ninth Telegram text runs once through the ordinary native turn, footer and one service card', async t => {
  const f = await nativeFixture(t); await prepareNinth(f);
  const text = 'Проверь уникальную девятую задачу А-984';
  await f.message(text);
  await assertOrdinaryAndCard(f, text);
});

test('ninth text from the named primary topic finishes the original introduction and replies there', async t => {
  const f = await nativeFixture(t);
  await prepareNinth(f);
  await enablePrivateTopicAliases();
  const text = 'Запрос при завершении знакомства в основной теме';
  await sendPrivateText(f, text, 101);
  await waitFor(() => f.messages.some(message => /fixture native reply|INTRO_PENDING_SCOPE_IDENTITY_MISMATCH/.test(message)));
  assert.equal(f.messages.find(message => message.includes('INTRO_PENDING_SCOPE_IDENTITY_MISMATCH')), undefined);
  await assertOrdinaryAndCard(f, text);
  const reply = f.messages.findIndex(message => message.includes('fixture native reply'));
  assert.equal(f.messageOptions[reply].message_thread_id, 101);
  const services = f.messages.findIndex(message => message.startsWith('<b>Какие сервисы подключить?</b>'));
  assert.equal(f.messageOptions[services].message_thread_id, 101);
});

test('clear in the named primary topic resets the General introduction only', async t => {
  const f = await nativeFixture(t);
  await prepareNinth(f);
  await enablePrivateTopicAliases();
  await sendPrivateText(f, '/clear', 102);
  assert.ok((await loadState()).state.codexBootstrap[scope]);
  await sendPrivateText(f, '/clear', 101);
  assert.equal((await loadState()).state.codexBootstrap, undefined);
});

test('ninth Telegram document is downloaded once and its prepared content reaches the ordinary native turn', async t => {
  const f = await nativeFixture(t); await prepareNinth(f);
  const body = 'Уникальное содержимое документа B-371';
  let downloads = 0, getFileCalls = 0;
  t.mock.method(f.bot.api, 'getFile', async () => { getFileCalls++; return {file_path:'owned-test-document.txt'}; });
  t.mock.method(globalThis, 'fetch', async url => {
    assert.match(String(url), /^https:\/\/api\.telegram\.org\/file\//);
    downloads++; return {ok:true, arrayBuffer:async()=>new TextEncoder().encode(body).buffer};
  });
  await f.bot.handleUpdate({ message: {message_id:81,date:1,chat:{id:42},from:{id:42},
    document:{file_id:'owned-doc',file_name:'note.txt',mime_type:'text/plain',file_size:body.length}, caption:'Проверь документ' } });
  await assertOrdinaryAndCard(f, body);
  assert.equal(downloads, 1); assert.equal(getFileCalls, 1);
  const calls = await f.calls(); assert.match(calls[1].prompt, /Проверь документ/);
  assert.match(calls[1].prompt, /\.media\//);
});

test('ninth Telegram voice is downloaded and transcribed once before the ordinary native turn', async t => {
  const f = await nativeFixture(t); await prepareNinth(f);
  process.env.DEEPGRAM_API_KEY = 'synthetic-stt-key'; delete process.env.STT_COMMAND;
  const transcript = 'Озвученная задача C-736'; let downloads = 0, transcriptions = 0;
  t.mock.method(f.bot.api, 'getFile', async () => ({file_path:'owned-test-voice.ogg',file_size:4}));
  t.mock.method(globalThis, 'fetch', async url => {
    if (String(url).startsWith('https://api.deepgram.com/')) {
      transcriptions++; return {ok:true,json:async()=>({results:{channels:[{alternatives:[{transcript}]}]}})};
    }
    assert.match(String(url), /^https:\/\/api\.telegram\.org\/file\//);
    downloads++;return {ok:true,arrayBuffer:async()=>Uint8Array.from([79,103,103,83]).buffer};
  });
  await f.bot.handleUpdate({ message:{message_id:82,date:1,chat:{id:42},from:{id:42},voice:{file_id:'voice',duration:2}} });
  await assertOrdinaryAndCard(f, transcript);
  assert.equal(downloads, 1); assert.equal(transcriptions, 1);
});

test('/stop interrupts the ninth ordinary native turn after summary without replay or service card', async t => {
  const f = await nativeFixture(t); await prepareNinth(f);
  await f.message('fixture wait for stop');
  await waitFor(() => fs.access(f.started).then(() => true, () => false));
  await f.message('/stop');
  await waitFor(() => f.edits.some(text => text.includes('Моя остановочка')));
  await f.bot.stop();
  const calls = await f.calls();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map(call => call.kind), ['codex-exec', 'codex-app-turn']);
  assert.match(calls[0].prompt, /Верни только один JSON-объект строго вида/);
  assert.equal((calls[1].prompt.match(/fixture wait for stop/g) || []).length, 1);
  assert.equal(f.messages.filter(text => text.startsWith('<b>Какие сервисы подключить?</b>')).length, 0);
});

async function stagedRecovery(f, {updateId = 2020, prompt = 'prepared owner request', threadId = null} = {}) {
  const {state} = await loadState();
  await saveState({...state, codexBootstrap:{[scope]:{
    workspace:f.workspace, profileDir:f.profile, turns:8, sessionId:'ext:codex:'+introduction,
  }}});
  const journal=createIntroPendingJournal();
  const record={id:'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',scope:threadId ? `42:42:${threadId}` : scope,prompt,chatId:42,userId:42,threadId,
    incomingMessageId:99,statusId:777,updateId,sourceUpdateIds:[updateId],requireCodex:true,
    project:'alpha',epoch:Number.isSafeInteger(state.sessionEpoch)?state.sessionEpoch:0,
    profileDir:f.profile,workspace:f.workspace,cwd:await fs.realpath(f.project),sessionId:'ext:codex:'+introduction};
  await journal.stage(record);
  return {journal, record};
}

test('restart recovers prepared ninth input without repeating document download or fabricating an update', async t => {
  const f=await nativeFixture(t);
  const prompt='prepared document content is already available';
  const {journal}=await stagedRecovery(f,{prompt});
  let downloads=0;
  t.mock.method(globalThis,'fetch',async()=>{downloads++;throw Error('unexpected download');});
  await f.bot[Symbol.for('msb.recoverIntroPending')]();
  await waitFor(async()=>f.messages.some(text=>text.includes('fixture native reply')) && (await journal.list()).length===0);
  const calls=await f.calls();
  assert.equal(calls.length,2);
  assert.match(calls[1].prompt,/prepared document content is already available/);
  assert.equal(calls.filter(call=>call.prompt.includes(prompt)).length,1);
  assert.equal(downloads,0);
});

test('General deduplicates a recovered handoff for the named primary topic', async t => {
  const f = await nativeFixture(t);
  await enablePrivateTopicAliases();
  const prompt = 'До перезапуска запрос сохранён в основной теме';
  const {journal} = await stagedRecovery(f, {prompt, threadId: 101});
  await sendPrivateText(f, prompt);
  await waitFor(() => f.messages.some(message => /fixture native reply|Контекст предыдущего запроса изменился/.test(message)));
  assert.equal(f.messages.find(message => message.includes('Контекст предыдущего запроса изменился')), undefined);
  await assertOrdinaryAndCard(f, prompt);
  const reply = f.messages.findIndex(message => message.includes('fixture native reply'));
  assert.equal(f.messageOptions[reply].message_thread_id, 101);
  await waitFor(async () => (await journal.list()).length === 0);
});

test('restart never replays a started ninth input and reports the uncertain result', async t => {
  const f=await nativeFixture(t);
  const {journal,record}=await stagedRecovery(f);
  assert.equal((await journal.claim(record.id)).status,'started');
  await f.bot[Symbol.for('msb.recoverIntroPending')]();
  assert.ok(f.edits.some(text=>text.includes('не удалось определить')));
  assert.equal((await journal.list()).length,0);
  await assert.rejects(f.calls,{code:'ENOENT'});
});

test('a duplicated Telegram update for a prepared input is not preprocessed or sent twice', async t => {
  const f=await nativeFixture(t);
  const {journal}=await stagedRecovery(f,{updateId:4444});
  const previousEdits=f.edits.length;
  await f.bot.handleUpdate({update_id:4444,message:{message_id:99,chat:{id:42},from:{id:42},voice:{file_id:'fixture-voice',duration:3}}});
  assert.equal((await journal.list()).length,1);
  await assert.rejects(f.calls,{code:'ENOENT'});
  assert.equal(f.edits.length,previousEdits,JSON.stringify(f.edits));
});

test('reset makes a prepared old-scope request ineligible for automatic recovery', async t => {
  const f=await nativeFixture(t);
  const {journal}=await stagedRecovery(f);
  await f.message('/clear');
  await f.bot[Symbol.for('msb.recoverIntroPending')]();
  assert.ok(f.edits.some(text=>text.includes('Контекст предыдущего запроса изменился')));
  assert.equal((await journal.list()).length,0);
  await assert.rejects(f.calls,{code:'ENOENT'});
});

test('/stop cancels a prepared handoff during summary and never resumes the original input', async t => {
  const f=await nativeFixture(t);
  const {journal}=await stagedRecovery(f);
  await fs.writeFile(f.holdSummary,'hold');
  await f.bot[Symbol.for('msb.recoverIntroPending')]();
  await waitFor(()=>fs.access(f.started).then(()=>true,()=>false));
  await f.message('/stop');
  await waitFor(async()=> (await journal.list()).some(item=>item.status==='cancelled'));
  const [cancelled]=await journal.list();
  assert.equal(Object.hasOwn(cancelled,'prompt'),false);
  await fs.unlink(f.holdSummary);
  await f.bot[Symbol.for('msb.recoverIntroPending')]();
  await f.bot.handleUpdate({update_id:2020,message:{message_id:99,text:'prepared owner request',chat:{id:42},from:{id:42}}});
  const calls=await f.calls();
  assert.equal(calls.length,1);
  assert.ok(!calls[0].prompt.includes('prepared owner request'));
});

test('primary topic /stop cancels a durable General handoff before restart', async t => {
  const f = await nativeFixture(t);
  await enablePrivateTopicAliases();
  const {journal} = await stagedRecovery(f);
  await sendPrivateText(f, '/stop', 102);
  assert.equal((await journal.list())[0].status, 'prepared', 'the other topic does not own the handoff');
  await sendPrivateText(f, '/stop', 101);
  const [cancelled] = await journal.list();
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(Object.hasOwn(cancelled, 'prompt'), false);
  assert.match(f.messages.at(-1), /Моя остановочка/);
  await f.bot.start();
  await assert.rejects(f.calls, {code:'ENOENT'});
});

test('General /stop fences a named-primary handoff already being recovered', async t => {
  const f = await nativeFixture(t);
  await enablePrivateTopicAliases();
  const {journal} = await stagedRecovery(f, {threadId: 101});
  const realpath = fs.realpath;
  const {promise: resume, resolve: release} = Promise.withResolvers();
  let validating = false;
  t.mock.method(fs, 'realpath', async (file, ...args) => {
    if (file === f.project && !validating) {
      validating = true;
      await resume;
    }
    return realpath(file, ...args);
  });
  const recovery = f.bot[Symbol.for('msb.recoverIntroPending')]();
  try {
    await waitFor(() => validating);
    await sendPrivateText(f, '/stop');
  } finally { release(); }
  assert.equal((await recovery).size, 0);
  assert.equal((await journal.list())[0].status, 'cancelled');
  await assert.rejects(f.calls, {code:'ENOENT'});
});

test('service shutdown preserves an unstarted handoff and restart processes it once', async t => {
  const f=await nativeFixture(t);
  const {journal}=await stagedRecovery(f);
  await fs.writeFile(f.holdSummary,'hold');
  await f.bot[Symbol.for('msb.recoverIntroPending')]();
  await waitFor(()=>fs.access(f.started).then(()=>true,()=>false));
  await f.bot.stop();
  assert.equal((await journal.list())[0].status,'prepared');
  await fs.unlink(f.holdSummary);
  await f.bot.start();
  await waitFor(async()=>f.messages.some(text=>text.includes('fixture native reply')) && (await journal.list()).length===0);
  const calls=await f.calls();
  assert.equal(calls.filter(call=>call.prompt.includes('prepared owner request')).length,1);
});

test('concurrent recovery requests enqueue and deliver the pending input only once', async t => {
  const f=await nativeFixture(t);
  const {journal}=await stagedRecovery(f);
  const recover=f.bot[Symbol.for('msb.recoverIntroPending')];
  await Promise.all([recover(),recover(),recover()]);
  await waitFor(async()=>f.messages.some(text=>text.includes('fixture native reply')) && (await journal.list()).length===0);
  const calls=await f.calls();
  assert.equal(calls.filter(call=>call.prompt.includes('prepared owner request')).length,1);
  assert.equal(f.messages.filter(text=>text.includes('fixture native reply')).length,1);
  assert.equal([...f.edits,...f.messages].some(text=>text.includes('Контекст предыдущего запроса изменился')),false);
});

test('a new ordinary session without an epoch bump prevents recovery into the wrong conversation', async t => {
  const f=await nativeFixture(t);
  const {journal}=await stagedRecovery(f);
  const {state}=await loadState();
  await saveState({...state,ccSessionId:'ext:codex:'+ordinary});
  await f.bot[Symbol.for('msb.recoverIntroPending')]();
  assert.ok(f.edits.some(text=>text.includes('Контекст предыдущего запроса изменился')));
  assert.equal((await journal.list()).length,0);
  await assert.rejects(f.calls,{code:'ENOENT'});
});

test('an in-flight first-session reservation is not overwritten by the recovered handoff', async t => {
  const f=await nativeFixture(t);
  const {journal}=await stagedRecovery(f);
  const {state}=await loadState();
  await saveState({...state,pendingCcSessionStarts:{codex:'another-reservation'}});
  await f.bot[Symbol.for('msb.recoverIntroPending')]();
  await waitFor(()=>f.messages.some(text=>text.includes('Запрос сохранён')));
  const calls=await f.calls();
  assert.equal(calls.length,1);
  assert.ok(!calls[0].prompt.includes('prepared owner request'));
  assert.equal((await journal.list())[0].status,'prepared');
  assert.equal((await loadState()).state.pendingCcSessionStarts.codex,'another-reservation');
});

test('summary failure retains the input, explains no repeat is needed, and a repeated text runs only once', async t => {
  const f=await nativeFixture(t);
  const prompt='prepared owner request';
  const {journal}=await stagedRecovery(f,{prompt});
  await fs.writeFile(f.failSummary,'fail');
  await f.bot[Symbol.for('msb.recoverIntroPending')]();
  await waitFor(()=>f.messages.some(text=>text.includes('повторно отправлять его не нужно')));
  assert.equal((await journal.list())[0].status,'prepared');
  await fs.unlink(f.failSummary);
  await f.message(prompt);
  await waitFor(async()=>f.messages.some(text=>text.includes('fixture native reply')) && (await journal.list()).length===0);
  const calls=await f.calls();
  assert.equal(calls.filter(call=>call.prompt.includes(prompt)).length,1);
});

test('an identical retry while the recovered ordinary model runs is not queued a second time', async t => {
  const f=await nativeFixture(t);
  const prompt='fixture wait for release';
  const {journal}=await stagedRecovery(f,{prompt});
  await f.bot[Symbol.for('msb.recoverIntroPending')]();
  await waitFor(()=>fs.access(f.started).then(()=>true,()=>false));
  assert.equal((await journal.list())[0].status,'started');
  await f.message(prompt);
  await fs.writeFile(f.release,'release');
  await waitFor(async()=>f.messages.some(text=>text.includes('fixture native reply')) && (await journal.list()).length===0);
  await new Promise(resolve=>setTimeout(resolve,150));
  const calls=await f.calls();
  assert.equal(calls.filter(call=>call.prompt.includes(prompt)).length,1);
});

test('a known pre-launch failure restores prepared state and tells the owner not to resend', async t => {
  const id='aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const f=await fixture(t,async options=>{
    assert.equal((await createIntroPendingJournal().claim(id)).status,'started');
    options.onIntroPendingClaimed();
    throw new Error('synthetic preflight failure');
  });
  const {state}=await loadState();
  await saveState({...state,ccSessionId:undefined,sessionEpoch:0});
  const journal=createIntroPendingJournal();
  await journal.stage({id,scope,prompt:'owner original',chatId:42,userId:42,threadId:null,
    incomingMessageId:99,statusId:777,updateId:null,sourceUpdateIds:[],requireCodex:true,
    project:null,epoch:0,profileDir:path.join(f.home,'.codex'),workspace:f.workspace,
    cwd:await fs.realpath(f.workspace),sessionId:null,activeSessionId:null});
  await f.bot[Symbol.for('msb.recoverIntroPending')]();
  await waitFor(async()=>f.messages.some(text=>text.includes('повторно отправлять его не нужно')) &&
    (await journal.list())[0]?.status==='prepared');
  assert.equal((await journal.list())[0].prompt,'owner original');
});

test('a missing actual launcher leaves the request prepared instead of claiming it ran', async t => {
  const f=await fixture(t,runAgentTurn);
  // Debian can have a real Claude CLI in /usr/bin. Point to a nonexistent
  // fixture directory so this test proves pre-spawn ENOENT on every host.
  process.env.PATH=path.join(f.home,'missing-bin');
  const {state}=await loadState();
  await saveState({...state,ccSessionId:undefined,sessionEpoch:0});
  await fs.writeFile(path.join(f.workspace,'.iia-bootstrapped'),'done');
  const journal=createIntroPendingJournal();
  const id='aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  await journal.stage({id,scope,prompt:'owner never started',chatId:42,userId:42,threadId:null,
    incomingMessageId:99,statusId:777,updateId:123,sourceUpdateIds:[123],requireCodex:true,
    project:null,epoch:0,profileDir:path.join(f.home,'.codex'),workspace:f.workspace,
    cwd:await fs.realpath(f.workspace),sessionId:null,activeSessionId:null});
  await f.bot[Symbol.for('msb.recoverIntroPending')]();
  await waitFor(async()=>f.messages.some(text=>text.includes('повторно отправлять его не нужно')) &&
    (await journal.list())[0]?.status==='prepared');
  assert.equal((await journal.list())[0].prompt,'owner never started');
});

test('a new repeat after reset is not swallowed when the old pending input is stale', async t => {
  let calls=0;
  const f=await fixture(t,async()=>{calls++;return {ok:true,text:'new request handled'};});
  const {state}=await loadState();
  await saveState({...state,ccSessionId:undefined,sessionEpoch:1});
  const journal=createIntroPendingJournal();
  await journal.stage({id:'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',scope,prompt:'resend after clear',chatId:42,userId:42,
    threadId:null,incomingMessageId:99,statusId:777,updateId:123,sourceUpdateIds:[123],requireCodex:true,
    project:null,epoch:0,profileDir:path.join(f.home,'.codex'),workspace:f.workspace,
    cwd:await fs.realpath(f.workspace),sessionId:null,activeSessionId:null});
  await f.message('resend after clear');
  await waitFor(()=>calls===1 && f.messages.some(text=>text.includes('new request handled')));
  assert.equal((await journal.list()).length,0);
});

test('/clear during a running recovery does not swallow the next identical message', async t => {
  const f=await nativeFixture(t);
  const prompt='prepared owner request';
  const {journal}=await stagedRecovery(f,{prompt});
  await fs.writeFile(f.holdSummary,'hold');
  await f.bot[Symbol.for('msb.recoverIntroPending')]();
  await waitFor(()=>fs.access(f.started).then(()=>true,()=>false));
  await f.message('/clear');
  await f.message(prompt);
  await fs.unlink(f.holdSummary);
  await waitFor(async()=>{
    try { return f.messages.some(text=>text.includes('fixture native reply')) &&
      (await f.calls()).some(call=>call.prompt.includes(prompt)); } catch { return false; }
  });
  const calls=await f.calls();
  assert.equal(calls.filter(call=>call.prompt.includes(prompt)).length,1);
  const [old]=await journal.list();
  assert.equal(old?.status,'cancelled');
});

test('album collection retains each original Telegram update ID for handoff deduplication', () => {
  let ready, fire;
  const albums=createAttachmentAlbums({onReady:entry=>{ready=entry;},setTimer:fn=>(fire=fn,{unref(){}}),clearTimer(){}});
  const ctx=id=>({update:{update_id:id},message:{message_id:id,chat:{id:42}},chat:{id:42}});
  albums.addPhoto('fixture-group',{ctx:ctx(1001),photos:[{fileId:'a'}]});
  albums.addPhoto('fixture-group',{ctx:ctx(1002),photos:[{fileId:'b'}]});
  fire();
  assert.deepEqual(ready.sourceUpdateIds,[1001,1002]);
});

test('an earlier update from a prepared album is not downloaded or submitted again', async t => {
  const f=await nativeFixture(t);
  const {journal,record}=await stagedRecovery(f,{updateId:1002});
  await journal.remove(record.id);
  await journal.stage({...record,sourceUpdateIds:[1001,1002]});
  let downloads=0;
  t.mock.method(globalThis,'fetch',async()=>{downloads++;throw Error('unexpected download');});
  const previousEdits=f.edits.length;
  await f.bot.handleUpdate({update_id:1001,message:{message_id:1001,chat:{id:42},from:{id:42},
    media_group_id:'fixture-group',photo:[{file_id:'fixture',file_size:4}]}});
  assert.equal(downloads,0);
  assert.equal(f.edits.length,previousEdits);
  assert.equal((await journal.list()).length,1);
  await assert.rejects(f.calls,{code:'ENOENT'});
});
