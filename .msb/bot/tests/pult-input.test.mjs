import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fixture } from './helpers/menu-fixture.mjs';
import { readEnvMap, setEnvKey } from '../src/env/store.mjs';
import { loadState, saveState } from '../src/state.mjs';
import { setPendingAuth, getPendingAuth, clearPendingAuth } from '../../../.msb/bot/src/providers/auth.mjs';
import { setPendingLocalIp, getPendingLocalIp, clearPendingLocalIp } from '../../../.msb/bot/src/providers/local-ssh.mjs';

async function pultFixture(t) {
  let entered;
  const turnEntered = new Promise(resolve => { entered = resolve; });
  const turns = [], f = await fixture(t, async request => { turns.push(request.prompt); entered(); return { ok: true, text: 'fixture response' }; });
  // Production IPC still writes into the synthetic HOME. Supply only its response;
  // no host /run state, helper, service reload or external HTTP is used.
  const readFile = fs.readFile.bind(fs), requests = [];
  t.mock.method(fs, 'readFile', async (file, ...args) => {
    if (String(file) !== '/run/msb-engine/state.json') return readFile(file, ...args);
    let request;
    try { request = JSON.parse(await readFile(path.join(f.home, '.msb/engine/request'), 'utf8')); } catch {}
    if (request) {
      if (!requests.some(r => r.id === request.id)) requests.push(request);
      await fs.unlink(path.join(f.home, '.msb/engine/request'));
    }
    const last = requests.at(-1);
    return JSON.stringify({ pult: { installed: true, enabled: true, active: true }, last: last ? { id: last.id, code: 'OK', result: 'done' } : null });
  });
  t.after(() => { clearPendingAuth(42); clearPendingLocalIp(42); });
  return { ...f, turns, requests, async waitForTurn() {
    let timeout;
    try {
      await Promise.race([turnEntered, new Promise((_, reject) => { timeout = setTimeout(() => reject(Error('Next task never entered the runner')), 5_000); })]);
    } finally { clearTimeout(timeout); }
  } };
}

const fields = [
  ['password', 'settings:pult'], ['tg-token', 'settings:pult'],
  ['url', 'settings:pult'], ['session', 'settings:pult'],
  ['listen:custom', 'settings:pult:listen'],
];

for (const [rawBotId, expectedBotId] of [
  ['default', 'default'], ['second_bot', 'second_bot'], [' second_bot ', 'second_bot'],
]) for (const [kind, action, exercise] of [
  ['enable', 'enable-pult', async f => f.callback('settings:pult:on')],
  ['disable', 'disable-pult', async f => f.callback('settings:pult:off')],
  ['preset', 'reload-pult', async f => f.callback('settings:pult:session:set:12')],
  ['form', 'reload-pult', async f => {
    await f.callback('settings:pult:password');
    await f.message('fixture-pult-password');
  }],
]) test(`Pult ${kind} submits the current bot ID for ${JSON.stringify(rawBotId)}`, async t => {
  const f = await pultFixture(t);
  process.env.MSB_BOT_ID = rawBotId;
  await exercise(f);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].action, action);
  assert.equal(f.requests[0].bot_id, expectedBotId);
});

for (const provider of ['codex', 'claude']) test(`Pult reload keeps the selected ${provider} conversation`, async t => {
  const f = await pultFixture(t);
  const before = (await loadState()).state;
  before.extAuthBypass = provider === 'codex' ? 'codex' : undefined;
  before.ccSessionId = provider === 'codex' ? before.ccSessionId : 'fixture-claude-session';
  await saveState(before);
  await f.callback('settings:pult:session:set:12');
  assert.equal(f.requests[0].action, 'reload-pult');
  assert.equal(f.requests[0].bot_id, 'default');
  const after = (await loadState()).state;
  assert.equal(after.extAuthBypass, before.extAuthBypass);
  assert.equal(after.ccSessionId, before.ccSessionId);
});

for (const [field, back] of fields) test(`Pult input: ${field} Back ends only its form before the next task`, async t => {
  const f = await pultFixture(t);
  await f.callback(`settings:pult:${field}`);
  assert.ok(f.editOptions.at(-1).reply_markup.inline_keyboard.flat().some(b => b.text === '« Назад' && b.callback_data === back));
  const before = [...(await readEnvMap()).map];
  await f.callback(back);
  await f.message('ordinary task after going back');
  await f.waitForTurn();
  assert.deepEqual(f.turns, ['ordinary task after going back']);
  assert.deepEqual([...(await readEnvMap()).map], before);
  assert.deepEqual(f.requests, []);
});

for (const [field, value, key] of [
  ['session', '12', 'PULT_SESSION_HOURS'], ['listen', '127.0.0.1', 'PULT_HOST'],
]) test(`Pult input: choosing the ${field} preset ends the custom input`, async t => {
  const f = await pultFixture(t);
  await f.callback(`settings:pult:${field === 'listen' ? 'listen:custom' : field}`);
  await f.callback(`settings:pult:${field}:set:${value}`);
  assert.equal((await readEnvMap()).map.get(key), value);
  assert.equal(f.requests.length, 1);assert.equal(f.requests[0].action, 'reload-pult');
  const before = [...(await readEnvMap()).map];
  await f.message('ordinary task after choosing preset');
  await f.waitForTurn();
  assert.deepEqual(f.turns, ['ordinary task after choosing preset']);
  assert.deepEqual([...(await readEnvMap()).map], before);
});

for (const [field] of fields) test(`Pult input: opening ${field} replaces stale provider/IP input ownership`, async t => {
  const f = await pultFixture(t);
  setPendingAuth(42, 'cursor', 42);setPendingLocalIp(42, { chatId: 42 });
  await f.callback(`settings:pult:${field}`);
  assert.equal(getPendingAuth(42), null);
  assert.equal(getPendingLocalIp(42), null);
  assert.deepEqual(f.requests, []);
});

test('Pult input control: unrelated env input is not cancelled by a stale Pult back/listen callback', async t => {
  const f = await pultFixture(t);
  for (const back of ['settings:pult', 'settings:pult:listen']) {
    await f.callback('settings:env:quick:FIXTURE_INPUT_KEY');
    await f.callback(back);
    await f.message('fixture value');
    await f.callback('settings:env:skip-comment',42,{messageId:f.messages.length});
    assert.equal((await readEnvMap()).map.get('FIXTURE_INPUT_KEY'), 'fixture value');
    assert.deepEqual(f.turns, []);
  }
});

// Optional deletion must bypass the new write-value guard, as before. Synthetic
// helper acknowledgements prove only routing, not real service reload or secrets.
for (const value of ['-', '   ']) test(`Pult input: optional alert token deletion via ${value === '-' ? 'dash' : 'blank'} retains reload`, async t => {
  const f = await pultFixture(t);
  await setEnvKey('PULT_TG_TOKEN', 'fixture-pult-value');
  await setEnvKey('KEEP', 'fixture-keep');
  await f.callback('settings:pult:tg-token');
  await f.message(value);
  const { map } = await readEnvMap();
  assert.equal(map.has('PULT_TG_TOKEN'), false);
  assert.equal(map.get('KEEP'), 'fixture-keep');
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].action, 'reload-pult');
  assert.deepEqual(f.turns, []);
  assert.deepEqual(f.restartRequests, []);
});
