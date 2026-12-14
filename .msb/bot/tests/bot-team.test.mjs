/** Bot team: role files, roster, delegation with approval and loop guards, memory filter. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ensureRoleFile, listTeamBots, roleFile, roleSummary, rosterPrompt, ROLE_TEMPLATE } from '../src/bots/team.mjs';
import { approvalFor, createDelegation, decideDelegation, parseDelegationMarkers, pollDelegations, processDelegationMarkers,
  readDelegation, setApprovalMode, readApprovalSettings, takeTopicResults, MAX_DEPTH } from '../src/bots/delegation.mjs';
import { filterMemory } from '../src/agent/memory-filter.mjs';

const PROVIDER_WORDS = /claude|codex|cursor|grok|qwen|openai|gpt|gemini/i;

async function team(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'msb-team-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const env = id => ({ HOME: home, MSB_BOT_ID: id });
  for (const [id, area] of [['main', 'разработка и сайты'], ['smm', 'соцсети и публикации'], ['personal', '']]) {
    await fs.mkdir(path.join(home, '.msb/bots', id), { recursive: true });
    await fs.writeFile(path.join(home, '.msb/bots', id, '.env'), 'BOT_TOKEN=x\n');
    if (area) await fs.writeFile(roleFile(id, env(id)), 'Имя: ' + id.toUpperCase() + '\nЗона ответственности: ' + area + '\n');
  }
  return { home, env };
}

test('role file: generic template once, summary ignores unfilled placeholders', async t => {
  const { env } = await team(t);
  assert.equal(await ensureRoleFile(env('personal')), true);
  assert.equal(await ensureRoleFile(env('personal')), false, 'never overwritten');
  assert.deepEqual(roleSummary(ROLE_TEMPLATE, 'x'), { id: 'x', name: 'x', area: '' });
  assert.doesNotMatch(ROLE_TEMPLATE, PROVIDER_WORDS);
});

test('roster lists the other bots from the bots directory with their areas', async t => {
  const { env } = await team(t);
  assert.equal((await listTeamBots(env('personal'))).length, 3);
  const text = await rosterPrompt(env('personal'));
  assert.match(text, /main.*разработка и сайты/);
  assert.match(text, /smm.*соцсети/);
  assert.doesNotMatch(text, /- personal/, 'not itself');
  assert.match(text, /\[ЗАДАЧА ДЛЯ: id-бота; проект: имя-проекта\]/);
  assert.doesNotMatch(text, PROVIDER_WORDS);
});

test('markers become delegations; unknown bot, self, loops and depth are refused', async t => {
  const { env } = await team(t);
  const parsed = parseDelegationMarkers('Разобрал.\n[ЗАДАЧА ДЛЯ: main]\nСделай лендинг\n[/ЗАДАЧА]\nГотово.');
  assert.deepEqual(parsed.tasks, [{ to: 'main', task: 'Сделай лендинг' }]);
  assert.doesNotMatch(parsed.text, /ЗАДАЧА/);
  const out = await processDelegationMarkers('[ЗАДАЧА ДЛЯ: main]x[/ЗАДАЧА][ЗАДАЧА ДЛЯ: ghost]y[/ЗАДАЧА]',
    { origin: { chatId: 1, threadId: 5 }, env: env('personal') });
  assert.equal(out.created.length, 1);
  assert.match(out.text, /передана боту main/);
  assert.match(out.text, /ghost: такого бота нет/);
  const first = out.created[0];
  assert.equal((await createDelegation({ to: 'personal', task: 'back', parent: first }, env('main'))).reason, 'loop');
  assert.equal((await createDelegation({ to: 'main', task: 'me' }, env('main'))).reason, 'self');
  const second = (await createDelegation({ to: 'smm', task: 'post', parent: first }, env('main'))).record;
  assert.equal(second.depth, 2);
  assert.deepEqual(second.chain, ['personal', 'main']);
  assert.equal(second.rootId, first.id);
  const third = await createDelegation({ to: 'personal', task: 'z', parent: second }, env('smm'));
  assert.equal(third.reason, 'loop');
  assert.equal(MAX_DEPTH, 2);
});

test('by default the receiver asks the owner with buttons and runs only after approval; result returns to the topic', async t => {
  const { env } = await team(t);
  const { record } = await createDelegation({ to: 'main', task: 'Сделай X', origin: { chatId: 42, threadId: 7 } }, env('personal'));
  const sent = [];
  let runs = 0;
  const runTurn = async () => { runs++; return { ok: true, text: 'Сделал X' }; };
  await pollDelegations({ send: m => sent.push(m), runTurn, env: env('main') });
  assert.equal(runs, 0);
  assert.deepEqual(sent[0].keyboard.inline_keyboard[0].map(b => b.callback_data), ['dlg:ok:' + record.id, 'dlg:no:' + record.id]);
  await pollDelegations({ send: m => sent.push(m), runTurn, env: env('main') });
  assert.equal(sent.length, 1, 'asked once');
  assert.equal(await decideDelegation(record.id, true, env('smm')), null, 'another bot cannot decide');
  assert.equal((await decideDelegation(record.id, true, env('main'))).status, 'approved');
  await pollDelegations({ send: m => sent.push(m), runTurn, env: env('main') });
  assert.equal(runs, 1);
  assert.equal((await readDelegation(record.id, env('main'))).status, 'done');
  const back = [];
  await pollDelegations({ send: m => back.push(m), runTurn, env: env('personal') });
  assert.deepEqual(back[0].origin, { chatId: 42, threadId: 7 });
  assert.match(back[0].text, /Сделал X/);
  assert.match(await takeTopicResults({ threadId: 7, env: env('personal') }), /Сделал X/);
  assert.equal(await takeTopicResults({ threadId: 7, env: env('personal') }), '', 'read once');
});

test('approval mode: pass at once per owner or per bot', async t => {
  const { env } = await team(t);
  await setApprovalMode('auto', {}, env('main'));
  await setApprovalMode('ask', { bot: 'smm' }, env('main'));
  const settings = await readApprovalSettings(env('main'));
  assert.equal(approvalFor(settings, 'main'), 'auto');
  assert.equal(approvalFor(settings, 'smm'), 'ask');
  const { record } = await createDelegation({ to: 'main', task: 't' }, env('personal'));
  let runs = 0;
  await pollDelegations({ send: () => {}, runTurn: async () => { runs++; return { ok: true, text: 'ok' }; }, env: env('main') });
  await pollDelegations({ send: () => {}, runTurn: async () => { runs++; return { ok: true, text: 'ok' }; }, env: env('main') });
  assert.equal(runs, 1);
  assert.equal((await readDelegation(record.id, env('main'))).auto, true);
});

test('memory: sections for other bots/projects are left out, the rest fits the budget', () => {
  const text = ['# Память', 'общий факт', '## Сайт [проект: site]', 'про сайт', '## SMM [бот: smm]', 'про соцсети',
    '## Общее', 'ещё факт'].join('\n');
  const main = filterMemory(text, { botId: 'main', projects: ['site'] }).text;
  assert.match(main, /про сайт/);
  assert.doesNotMatch(main, /про соцсети/);
  assert.doesNotMatch(filterMemory(text, { botId: 'smm', projects: [] }).text, /про сайт/);
  const big = '# Память\nшапка\n' + Array.from({ length: 50 }, (_, i) => '## Запись ' + i + '\n' + 'x'.repeat(400)).join('\n');
  const cut = filterMemory(big, { botId: 'main', budget: 3000, file: '/w/MEMORY.md' });
  assert.equal(cut.trimmed, true);
  assert.ok(cut.text.length <= 3200);
  assert.match(cut.text, /Запись 49/);
  assert.match(cut.text, /шапка/);
  assert.match(cut.text, /\/w\/MEMORY\.md/);
});
