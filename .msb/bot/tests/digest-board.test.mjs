import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readCorpus } from '../src/digest/corpus.mjs';
import { answerDigestTurn, inDigestTopic } from '../src/digest/ingress.mjs';
import { deliverPackage, enqueueHandoff, takeThreadPrefix, writeThreadContext } from '../src/digest/handoff.mjs';
import { parseModelItems } from '../src/digest/interpret.mjs';
import { classifyReply, fingerprint, localParts, reconcile } from '../src/digest/policy.mjs';
import { digestSettingsScreen } from '../src/digest/settings-screen.mjs';
import { evidenceFindings, markOwnerReturns } from '../src/digest/signals.mjs';
import { readBoard, toggleDay, updateBoard } from '../src/digest/store.mjs';
import { formatList, runDigestTick } from '../src/digest/tick.mjs';

const MONDAY = Date.parse('2026-12-07T06:30:00Z');
const TUESDAY = Date.parse('2026-12-08T12:30:00Z');
const THURSDAY = Date.parse('2026-12-10T06:30:00Z');
const NEXT_MONDAY = Date.parse('2026-12-14T06:30:00Z');
const LONG = 'Нужно каждый раз вручную выгружать остатки склада в таблицу и сверять их с приёмкой до закрытия смены.';

async function tempEnv(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'msb-digest-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  return {
    HOME: home,
    MSB_BOT_ID: 'default',
    MSB_RUNTIME_PROFILE: 'msb',
    AUTONOMY_DIR: path.join(home, 'autonomy'),
  };
}

async function writeTopic(env, bot, thread, text, name = 'Работа') {
  const root = path.join(env.HOME, '.msb', 'bots', bot);
  await fs.mkdir(path.join(root, 'topic-transcripts'), { recursive: true });
  await fs.writeFile(path.join(root, 'topic-transcripts', `${thread}.txt`), text);
  let state = {};
  try { state = JSON.parse(await fs.readFile(path.join(root, 'state.json'), 'utf8')); } catch { /* первая тема */ }
  state.privateTopics ||= { topics: {} };
  state.privateTopics.topics[String(thread)] = { ...(state.privateTopics.topics[String(thread)] || {}), name };
  await fs.writeFile(path.join(root, 'state.json'), JSON.stringify(state));
}

test('local clock matches the default week', () => {
  assert.deepEqual(localParts(new Date(MONDAY), 'Europe/Moscow'), { weekday: 1, dayKey: '2026-12-07', hour: 9 });
  assert.equal(localParts(new Date(TUESDAY), 'Europe/Moscow').weekday, 2);
  assert.equal(localParts(new Date(TUESDAY), 'Europe/Moscow').hour, 15);
});

test('reply binds a number and keeps a bare refusal from erasing a list', () => {
  assert.deepEqual(classifyReply('не надо', 1), { action: 'reject', index: 0 });
  assert.deepEqual(classifyReply('не надо', 3), { action: 'ask' });
  assert.deepEqual(classifyReply('2 не надо', 3), { action: 'reject', index: 1 });
  assert.deepEqual(classifyReply('2 давай по расписанию', 3), { action: 'discuss', index: 1 });
  assert.equal(classifyReply('давай', 1).action, 'discuss');
});

test('empty monday sends nothing and does not ask the model', async t => {
  const env = await tempEnv(t);
  let calls = 0;
  const result = await runDigestTick({
    env, now: MONDAY, tz: 'Europe/Moscow',
    complete: () => { calls += 1; return '{"items":[]}'; },
    send: () => { throw new Error('empty list must not be sent'); },
  });
  assert.equal(calls, 0);
  assert.equal(result.results.find(row => row.kind === 'reminder').reason, 'empty');
  assert.equal((await readBoard(env)).slots.reminder, '2026-12-07');
});

test('a matching topic or reply id in a group does not consume a private digest item', async t => {
  const env = await tempEnv(t);
  await updateBoard(board => ({
    ...board, topicThreadId: 11, items: [{ id: 'a', fingerprint: 'reminder:a' }],
    deliveries: [{ messageId: 51, ids: ['a'] }],
  }), env);
  const ctx = {
    chat: { id: -7, type: 'supergroup' }, from: { id: 42 },
    message: { message_thread_id: 11, reply_to_message: { message_id: 51 } },
    reply: async () => {},
  };
  assert.equal(await answerDigestTurn(ctx, 'не надо', env), false);
  assert.equal(await inDigestTopic(ctx, env), false);
  assert.equal((await readBoard(env)).items.length, 1);

  ctx.chat = { id: 42, type: 'private' };
  assert.equal(await inDigestTopic(ctx, env), true);
  assert.equal(await answerDigestTurn(ctx, 'не надо', env), true);
  assert.equal((await readBoard(env)).items.length, 0);
});

test('a reply to an earlier digest acts on that letter after a newer one arrives', async t => {
  const env = await tempEnv(t);
  const items = [
    { id: 'a', kind: 'reminder', claim: 'Первая задача' },
    { id: 'b', kind: 'idea', claim: 'Вторая задача' },
  ].map(item => ({ ...item, status: 'open', why: 'Причина', fingerprint: fingerprint(item.kind, item.claim) }));
  await updateBoard(board => ({ ...board, topicThreadId: 11, items }), env);
  let messageId = 50;
  const send = async () => ({ message_id: ++messageId });
  for (const now of [MONDAY, TUESDAY]) {
    await runDigestTick({ env, now, tz: 'Europe/Moscow', ensureTopic: async () => 11, send });
  }
  const ctx = {
    chat: { id: 42, type: 'private' }, from: { id: 42 }, reply: async () => {},
    message: { message_thread_id: 11, reply_to_message: { message_id: 51 } },
  };
  await answerDigestTurn(ctx, 'не надо', env);
  assert.deepEqual((await readBoard(env)).items.map(item => item.id), ['b']);

  // A legacy letter without a recorded ID must not select the latest letter.
  ctx.message.reply_to_message.message_id = 49;
  await answerDigestTurn(ctx, 'не надо', env);
  assert.deepEqual((await readBoard(env)).items.map(item => item.id), ['b']);

  // A post attached to the topic root is an ordinary unquoted reply in the topic.
  ctx.message.reply_to_message.message_id = 11;
  await answerDigestTurn(ctx, 'не надо', env);
  assert.deepEqual((await readBoard(env)).items, []);
});

test('stalled task is reminded up to three times and then stays dark', async t => {
  const env = await tempEnv(t);
  await fs.mkdir(env.AUTONOMY_DIR, { recursive: true });
  await fs.writeFile(path.join(env.AUTONOMY_DIR, 'tasks.json'), JSON.stringify({
    tasks: [{
      id: 'stock', title: 'Сверить склад', prompt: 'Сверить склад', enabled: true,
      everyHours: 24, createdAt: new Date(MONDAY - 30 * 86400000).toISOString(),
    }, {
      id: 'healthy', title: 'Ежедневный отчёт', prompt: 'Ежедневный отчёт', enabled: true,
      everyHours: 24 * 30, createdAt: new Date(MONDAY - 30 * 86400000).toISOString(),
    }],
  }));
  await fs.writeFile(path.join(env.AUTONOMY_DIR, 'runs.jsonl'),
    `${JSON.stringify({ taskId: 'healthy', ok: true, at: new Date(MONDAY - 3600000).toISOString() })}\n`);
  const sent = [];
  const send = async ({ text }) => { sent.push(text); return { messageId: sent.length }; };
  await runDigestTick({ env, now: MONDAY, tz: 'Europe/Moscow', send });
  assert.equal(sent.length, 1);
  assert.match(sent[0], /Сверить склад/);
  assert.doesNotMatch(sent[0], /Ежедневный отчёт/);
  await runDigestTick({ env, now: THURSDAY, tz: 'Europe/Moscow', send });
  assert.equal(sent.length, 1);
  await runDigestTick({ env, now: NEXT_MONDAY, tz: 'Europe/Moscow', send });
  await runDigestTick({ env, now: NEXT_MONDAY + 7 * 86400000, tz: 'Europe/Moscow', send });
  assert.equal(sent.length, 3);
  await runDigestTick({ env, now: NEXT_MONDAY + 14 * 86400000, tz: 'Europe/Moscow', send });
  assert.equal(sent.length, 3);
  const dark = (await readBoard(env)).items.find(item => item.claim.includes('Сверить склад'));
  assert.equal(dark.status, 'dark');
  assert.equal(dark.sentCount, 3);
});

test('a repeated one-off becomes an idea and an invented model item does not', async t => {
  const env = await tempEnv(t);
  await writeTopic(env, 'default', 11, LONG);
  await writeTopic(env, 'smm', 12, LONG);
  const sent = [];
  await runDigestTick({
    env, now: TUESDAY, tz: 'Europe/Moscow',
    complete: async () => '```json\n{"items":[{"claim":"Купить новый офис","why":"Это было бы приятно владельцу.","excerpt":"купить новый офис в центре"}]}\n```',
    send: async ({ kind, text }) => { sent.push({ kind, text }); return { messageId: 7 }; },
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, 'idea');
  assert.match(sent[0].text, /регулярное исполнение/);
  assert.doesNotMatch(sent[0].text, /офис/);
});

test('a grounded model reminder is kept', async t => {
  const env = await tempEnv(t);
  const line = 'Надо отдельно напомнить поставщику про закрывающие документы до конца месяца.';
  await writeTopic(env, 'default', 4, line, 'Поставщик');
  const sent = [];
  await runDigestTick({
    env, now: MONDAY, tz: 'Europe/Moscow',
    complete: async () => JSON.stringify({ items: [{
      claim: 'Напомнить поставщику про документы',
      why: 'Просьба прозвучала и задачей не стала.',
      excerpt: line,
    }] }),
    send: async ({ text }) => { sent.push(text); return { messageId: 3 }; },
  });
  assert.equal(sent.length, 1);
  assert.match(sent[0], /поставщику/);
});

test('a model reminder is attributed only to a conversation containing its full quotation', async t => {
  const env = await tempEnv(t);
  const opening = 'В следующем месяце нужно связаться с поставщиком и ';
  await writeTopic(env, 'default', 11, opening + 'согласовать график поставок.', 'Поставки');
  const actual = opening + 'запросить договор.';
  await writeTopic(env, 'work', 12, actual, 'Договор');
  const claims = [
    { claim: 'Запросить договор', excerpt: actual },
    { claim: 'Обновить каталог', excerpt: opening + 'обновить каталог.' },
  ].map(item => ({ ...item, why: 'Просьба прозвучала в беседе.' }));
  let items;
  await runDigestTick({
    env, now: MONDAY, tz: 'Europe/Moscow', complete: async () => JSON.stringify({ items: claims }),
    send: async payload => { items = payload.items; return { message_id: 1 }; },
  });
  assert.deepEqual(items.map(({ claim, sourceBot, sourceThreadId }) => [claim, sourceBot, sourceThreadId]),
    [['Запросить договор', 'work', 12]]);
});

test('rejection tombstone blocks the same claim and a later mention can revive silence', async t => {
  const env = await tempEnv(t);
  const claim = 'Задача «Сверить склад» без движения';
  const fp = fingerprint('reminder', claim);
  const finding = {
    id: 'abababab', kind: 'reminder', claim, why: 'нет прогона', excerpt: 'Сверить склад',
    sourceBot: 'default', fingerprint: fp, ownerReturned: false, returnedAt: 0,
  };
  const blocked = reconcile({ items: [], tombstones: [{ fingerprint: fp }] }, [finding], MONDAY);
  assert.equal(blocked.outgoing.length, 0);
  const dark = {
    items: [{ ...finding, status: 'dark', sentCount: 3, darkAt: MONDAY - 5000, lastSentAt: MONDAY - 5000 }],
    tombstones: [],
  };
  await writeTopic(env, 'default', 3, 'Сверить склад ещё раз');
  const corpus = await readCorpus(env);
  const revived = markOwnerReturns([], dark, corpus);
  const next = reconcile(dark, revived, MONDAY);
  assert.equal(next.outgoing.length, 1);
  assert.equal(next.outgoing[0].sentCount, 0);
});

test('rejecting a 201st item keeps the first refusal effective after reload', async t => {
  const env = await tempEnv(t);
  const [first, other] = ['Первая идея', 'Последняя идея'].map((claim, i) => ({
    id: String(i), kind: 'idea', claim, why: 'Повторяющаяся задача', sourceBot: 'default',
    fingerprint: fingerprint('idea', claim),
  }));
  await updateBoard(board => ({
    ...board, topicThreadId: 11, items: [other], deliveries: [{ ids: [other.id] }],
    tombstones: [{ fingerprint: first.fingerprint, at: MONDAY },
      ...Array.from({ length: 199 }, (_, n) => ({ fingerprint: fingerprint('idea', 'идея ' + n), at: MONDAY }))],
  }), env);
  await answerDigestTurn({
    chat: { type: 'private', id: 42 }, from: { id: 42 },
    message: { message_thread_id: 11 }, reply: async () => {},
  }, 'не надо', env);
  const next = reconcile(await readBoard(env), [first, other], NEXT_MONDAY);
  assert.deepEqual(next.outgoing, []);
});

test('handoff keeps the source transcript and is consumed once', async t => {
  const env = await tempEnv(t);
  await writeTopic(env, 'default', 8, 'исходный текст темы');
  const source = path.join(env.HOME, '.msb', 'bots', 'default', 'topic-transcripts', '8.txt');
  const before = await fs.readFile(source, 'utf8');
  const item = {
    id: 'abcd1234', kind: 'idea', claim: 'Поставить сверку по расписанию',
    why: 'Дважды делали вручную.', sourceBot: 'smm', sourceTopic: 'Склад',
    excerpt: LONG, ownerText: 'давай', destThreadId: 15,
  };
  await enqueueHandoff('smm', item, env);
  let saved = '';
  const other = { ...env, MSB_BOT_ID: 'smm' };
  const { applyInbox } = await import('../src/digest/handoff.mjs');
  const done = await applyInbox(other, {
    writeExisting: async (threadId, text) => {
      saved = `${threadId}:${text}`;
      await writeThreadContext(threadId, text, other);
    },
    send: async () => {},
    createTopic: async () => 15,
  });
  assert.deepEqual(done, ['abcd1234']);
  assert.equal(await fs.readFile(source, 'utf8'), before);
  assert.match(saved, /Исходная сессия не изменялась/);
  assert.match(await takeThreadPrefix(15, other), /Склад/);
  assert.equal(await takeThreadPrefix(15, other), '');
});

test('settings expose the default days and can turn one off', async t => {
  const env = await tempEnv(t);
  const screen = await digestSettingsScreen(env);
  assert.match(screen.text, /пн, чт/);
  assert.match(screen.text, /вт/);
  await toggleDay('reminder', 1, env);
  const next = await digestSettingsScreen(env);
  assert.match(next.text, /чт/);
  assert.doesNotMatch(next.text, /Напоминания: пн/);
});

test('list text escapes markup', () => {
  const text = formatList('reminder', [{ claim: '<b>', why: 'почему это нужно сделать', sourceTopic: '', sourceBot: 'default' }]);
  assert.match(text, /&lt;b&gt;/);
});

test('model fence parses items and a broken answer is empty', () => {
  assert.equal(parseModelItems('не json').length, 0);
  assert.equal(parseModelItems('{"items":[{"claim":"a"}]}')[0].claim, 'a');
});

test('evidence does not treat one mention as an idea', async t => {
  const env = await tempEnv(t);
  await writeTopic(env, 'default', 2, LONG);
  const corpus = await readCorpus(env);
  assert.equal(evidenceFindings(corpus, 'idea', TUESDAY).length, 0);
});
