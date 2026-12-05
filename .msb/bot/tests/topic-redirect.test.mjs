import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture } from './helpers/menu-fixture.mjs';
import { saveState, updateState } from '../src/state.mjs';
import { listTasks } from '../src/autonomy/store.mjs';
import { resetGeneralParks, ROUTE_CARD_TEXT } from '../src/telegram/topic-route.mjs';

const chat = { id: 42, type: 'private' };
const from = { id: 42 };
const threadId = 18;

async function topicFixture(t, runTurn) {
  resetGeneralParks();
  t.after(resetGeneralParks);
  const f = await fixture(t, runTurn);
  await saveState({ engine: 'cc', extAuthBypass: 'codex', privateTopicPilot: true,
    privateTopics: { ready: true, chatId: chat.id, topics: { [threadId]: { name: 'Пример' } } } });
  return f;
}

const post = (f, id, text, thread) => f.bot.handleUpdate({ message: {
  message_id: id, chat, from, text, ...(thread ? { message_thread_id: thread, is_topic_message: true } : {}),
} });

async function park(f, id, text) {
  await post(f, id, text);
  assert.equal(f.messages.at(-1), ROUTE_CARD_TEXT);
  return { id: f.messages.length, buttons: f.messageOptions.at(-1).reply_markup.inline_keyboard.flat() };
}

function press(f, panel, label) {
  const button = panel.buttons.find(button => button.text === label);
  assert.ok(button, `Button ${label} is missing`);
  return pressData(f, panel.id, button.callback_data);
}

const pressData = (f, picker, data) => f.bot.handleUpdate({ callback_query: {
  id: `q-${picker}`, data, from, message: { chat, message_id: picker },
} });

test('redirected text uses the same interval recognition as text sent into a topic', async t => {
  const turns = [];
  const f = await topicFixture(t, async input => { turns.push(input); return { ok: true, text: 'fixture' }; });
  await post(f, 300, 'каждые 6 часов проверь тестовый статус', threadId);
  const panel = await park(f, 301, 'каждые 6 часов проверь тестовый журнал');
  await press(f, panel, 'Пример');
  const tasks = await listTasks();
  assert.deepEqual(tasks.map(task => task.everyHours), [6, 6]);
  assert.equal(turns.length, 0);
});

test('a stale or mismatched card cannot select, paginate or create a topic for a newer input', async t => {
  const f = await topicFixture(t);
  const old = await park(f, 310, 'первый тест');
  const current = await park(f, 311, 'второй тест');
  await press(f, old, 'Пример');
  await press(f, old, 'Новая тема');
  await pressData(f, old.id, 'topics:route-more');
  assert.equal(f.forwards.length, 0);
  assert.ok(f.callbackAnswers.slice(-3).every(([answer]) => /Время выбора/.test(answer?.text)));
  assert.ok(f.markupEdits.some(x => x.messageId === old.id && x.options.reply_markup.inline_keyboard.length === 0));

  resetGeneralParks();
  const afterRestart = await park(f, 312, 'третий тест');
  await press(f, current, 'Пример');
  await Promise.all([press(f, afterRestart, 'Пример'), press(f, afterRestart, 'Пример')]);
  assert.deepEqual(f.forwards.map(x => x.messageId), [312]);
  assert.ok(f.deleted.includes(312) && f.deleted.includes(afterRestart.id));
  assert.ok(!f.deleted.includes(310) && !f.deleted.includes(311));
});

test('an unacknowledged Telegram forward preserves the original and cannot be repeated', async t => {
  const f = await topicFixture(t);
  const panel = await park(f, 320, 'проверка потерянного ответа');
  let copies = 0;
  f.bot.api.forwardMessage = async () => { copies++; throw Error('fixture: response lost'); };
  await press(f, panel, 'Пример');
  await press(f, panel, 'Пример');
  assert.equal(copies, 1);
  assert.ok(!f.deleted.includes(320));
  assert.ok(f.edits.some(text => text.includes('Telegram не подтвердил перенос')));
  assert.ok(f.editOptions.some(options => options?.reply_markup?.inline_keyboard.length === 0));
});

test('a definite rejection is retryable on its own card and cannot displace a newer input', async t => {
  const f = await topicFixture(t);
  const real = f.bot.api.forwardMessage;
  const rejected = () => Object.assign(Error('fixture: refused'), { error_code: 400 });
  const first = await park(f, 330, 'временный отказ');
  f.bot.api.forwardMessage = async () => { throw rejected(); };
  await press(f, first, 'Пример');
  f.bot.api.forwardMessage = real;
  await press(f, first, 'Пример');
  assert.ok(f.deleted.includes(330));

  const earlier = await park(f, 331, 'отказ в процессе');
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.bot.api.forwardMessage = async () => { entered.resolve(); await release.promise; throw rejected(); };
  const routing = press(f, earlier, 'Пример');
  await entered.promise;
  let latest;
  try { latest = await park(f, 332, 'новое сообщение'); }
  finally { release.resolve(); }
  await routing;
  f.bot.api.forwardMessage = real;
  await press(f, latest, 'Пример');
  assert.deepEqual(f.forwards.map(x => x.messageId), [330, 332]);
  assert.ok(!f.deleted.includes(331));
});

test('changing the topic generation during the forward never admits into another conversation', async t => {
  const turns = [];
  const f = await topicFixture(t, async input => { turns.push(input); return { ok: true, text: 'fixture' }; });
  const forward = f.bot.api.forwardMessage;
  f.bot.api.forwardMessage = async (...args) => {
    const sent = await forward(...args);
    await updateState(state => { state.privateTopics.topics[threadId].generation = 1; return state; });
    return sent;
  };
  const card = await park(f, 340, 'смена контекста');
  await press(f, card, 'Пример');
  assert.equal(turns.length, 0);
  assert.ok(!f.deleted.includes(340));
  assert.ok(f.edits.some(text => text.includes('не подтвердил обработку')));
});

test('a successful delivery stays consumed when Telegram refuses to delete the original', async t => {
  const f = await topicFixture(t);
  const remove = f.bot.api.deleteMessage;
  f.bot.api.deleteMessage = async (chatId, id) => id === 350 ? false : remove(chatId, id);
  const card = await park(f, 350, 'отказ удаления');
  await press(f, card, 'Пример');
  await press(f, card, 'Пример');
  assert.equal(f.forwards.length, 1);
  assert.ok(f.edits.some(text => text.includes('Telegram не подтвердил удаление оригинала')));
  assert.ok(!f.deleted.includes(350));
});

test('a forwarded input waiting in the queue cannot fall back to the shared session', { timeout: 3000 }, async t => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const handled = Promise.withResolvers();
  const launches = [];
  const f = await topicFixture(t, async input => {
    launches.push(input.telegramTopic);
    if (launches.length === 1) { started.resolve(); await release.promise; }
    else handled.resolve();
    return { ok: true, text: 'fixture' };
  });
  t.after(() => release.resolve());
  const send = f.bot.api.sendMessage;
  f.bot.api.sendMessage = (...args) => {
    if (args[1].startsWith('Тема не привязана к сессии.')) handled.resolve();
    return send(...args);
  };
  await post(f, 359, 'текущая задача', threadId);
  try {
    await started.promise;
    const card = await park(f, 360, 'сообщение в очереди');
    await press(f, card, 'Пример');
    assert.ok(f.deleted.includes(360), 'The choice was accepted before the pilot was disabled');
    await updateState(state => { state.privateTopicPilot = false; return state; });
  } finally { release.resolve(); }
  await handled.promise;
  assert.deepEqual(launches, [{ chatId: chat.id, threadId }]);
});

test('the name form forwards the same input into the newly created topic', async t => {
  const f = await topicFixture(t);
  f.bot.api.createForumTopic = async () => ({ message_thread_id: 19, name: 'Новая тестовая тема' });
  const card = await park(f, 370, 'сообщение для новой темы');
  await press(f, card, 'Новая тема');
  await post(f, 371, 'Новая тестовая тема');
  assert.deepEqual(f.forwards.map(x => [x.messageId, x.options.message_thread_id]), [[370, 19]]);
  assert.ok(f.deleted.includes(370) && f.deleted.includes(card.id));
  assert.ok(!f.deleted.includes(371));
});
