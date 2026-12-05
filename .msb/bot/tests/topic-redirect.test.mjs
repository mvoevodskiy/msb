import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture } from './helpers/menu-fixture.mjs';
import { saveState } from '../src/state.mjs';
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
  return f.bot.handleUpdate({ callback_query: { id: `q-${panel.id}`, data: button.callback_data, from,
    message: { chat, message_id: panel.id } } });
}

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
