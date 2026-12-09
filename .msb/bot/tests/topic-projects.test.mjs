/** Project choice follows the dialogue topic and does not switch the whole bot. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fixture } from './helpers/menu-fixture.mjs';
import { loadState, saveState } from '../src/state.mjs';

const root = f => path.join(path.dirname(f.workspace), 'projects');
const exists = async p => fs.stat(p).then(() => true, () => false);
let messageId = 500;

async function dirs(f, names) {
  await fs.mkdir(root(f), { recursive: true });
  for (const name of names) await fs.mkdir(path.join(root(f), name));
}

function profile() {
  return {
    engine: 'cc', extAuthBypass: 'codex', activeProject: 'alpha',
    ccSessionId: 'ext:codex:0199a213-81c0-7800-8aa1-bbab2a035a53',
    parkedCcSessions: { claude: 'fixture-parked' },
    pendingCcSessionStarts: { codex: 'fixture-first' },
    sessionEpoch: 4, privateTopicPilot: true,
    privateTopics: {
      chatId: 42, ready: true,
      topics: {
        7: { name: 'Оплата', providerId: 'codex', project: 'gamma', sessionId: 'ext:codex:topic-seven', generation: 2 },
        8: { name: 'Сайт', providerId: 'codex', project: 'alpha', sessionId: 'ext:codex:topic-eight' },
      },
    },
  };
}

async function send(f, text, threadId) {
  await f.bot.handleUpdate({ message: {
    message_id: messageId++, text, from: { id: 42 }, chat: { id: 42, type: 'private' },
    ...(threadId ? { message_thread_id: threadId, is_topic_message: true } : {}),
  } });
}

function kept(state) {
  return {
    active: state.activeProject,
    session: state.ccSessionId,
    parked: state.parkedCcSessions,
    pending: state.pendingCcSessionStarts,
    epoch: state.sessionEpoch,
    other: state.privateTopics.topics[8],
  };
}

test('projects: a topic command stays in that topic and marks its project', async t => {
  const f = await fixture(t, undefined, { overlay: false });
  await dirs(f, ['alpha', 'gamma']);
  const before = profile();
  await saveState(before);
  await send(f, '/projects', 7);
  assert.equal(f.messageOptions.at(-1).message_thread_id, 7);
  assert.match(f.messages.at(-1), /▸ gamma — текущий/);
  assert.match(f.messages.at(-1), / {2}alpha/);
  assert.equal(f.messages.at(-1).includes('▸ alpha — текущий'), false);
  assert.deepEqual(kept(await loadState().then(r => r.state)), kept(before));
  assert.equal((await loadState()).state.privateTopics.topics[7].project, 'gamma');
  assert.equal((await loadState()).state.privateTopics.topics[7].sessionId, 'ext:codex:topic-seven');
});

test('projects: choosing in a topic resets only that topic session', async t => {
  const f = await fixture(t, undefined, { overlay: false });
  await dirs(f, ['alpha', 'beta', 'gamma']);
  const before = profile();
  await saveState(before);
  await send(f, '/project beta', 7);
  const state = (await loadState()).state;
  assert.equal(f.messageOptions.at(-1).message_thread_id, 7);
  assert.match(f.messages.at(-1), /Переключился на проект <code>beta<\/code>/);
  assert.equal(state.privateTopics.topics[7].project, 'beta');
  assert.equal(state.privateTopics.topics[7].sessionId, undefined);
  assert.equal(state.privateTopics.topics[7].generation, 3);
  assert.deepEqual(kept(state), kept(before));
});

test('projects: a topic button selects that topic and workspace clears only its project', async t => {
  const f = await fixture(t, undefined, { overlay: false });
  await dirs(f, ['alpha', 'beta', 'gamma']);
  const before = profile();
  await saveState(before);
  await f.callback('project:beta', 42, { threadId: 7, chatId: 42 });
  let state = (await loadState()).state;
  assert.equal(state.privateTopics.topics[7].project, 'beta');
  assert.equal(state.privateTopics.topics[7].sessionId, undefined);
  assert.deepEqual(kept(state), kept(before));
  assert.match(f.edits.at(-1), /Переключился на проект <code>beta<\/code>/);
  await f.callback('project:__default__', 42, { threadId: 7, chatId: 42 });
  state = (await loadState()).state;
  assert.equal(state.privateTopics.topics[7].project, null);
  assert.equal(state.activeProject, 'alpha');
  assert.equal(state.privateTopics.topics[8].project, 'alpha');
  assert.equal(state.privateTopics.topics[8].sessionId, 'ext:codex:topic-eight');
});

test('projects: General and an unbound topic do not switch the bot', async t => {
  const f = await fixture(t, undefined, { overlay: false });
  await dirs(f, ['alpha', 'beta', 'gamma']);
  const before = profile();
  await saveState(before);
  await send(f, '/projects');
  assert.equal(f.messages.at(-1), 'Проект выбирается в теме диалога.');
  assert.equal(f.messageOptions.at(-1).message_thread_id, undefined);
  await send(f, '/project beta', 9);
  assert.equal(f.messages.at(-1), 'Эта тема не привязана к сессии.');
  assert.equal(f.messageOptions.at(-1).message_thread_id, 9);
  await f.callback('menu:projects');
  assert.equal(f.messages.at(-1), 'Проект выбирается в теме диалога.');
  const state = (await loadState()).state;
  assert.deepEqual(kept(state), kept(before));
  assert.equal(state.privateTopics.topics[7].project, 'gamma');
  assert.equal(state.privateTopics.topics[7].sessionId, 'ext:codex:topic-seven');
});

test('projects and sessions: return inside a topic does not open the hub', async t => {
  const f = await fixture(t, undefined, { overlay: false });
  await dirs(f, ['alpha', 'gamma']);
  await saveState(profile());
  await send(f, '/projects', 7);
  const projectButtons = f.messageOptions.at(-1).reply_markup.inline_keyboard.flat();
  assert.ok(projectButtons.some(button => button.callback_data === 'topic:closed'));
  assert.equal(projectButtons.some(button => button.callback_data === 'menu:back' || button.callback_data === 'menu:close'), false);
  await f.callback('topic:closed', 42, { threadId: 7, chatId: 42 });
  assert.equal(f.edits.at(-1), 'Список закрыт.');
  assert.deepEqual(f.editOptions.at(-1).reply_markup.inline_keyboard, []);
  assert.equal(f.edits.some(text => text.includes('Готов. Пиши задачу')), false);

  await f.callback('sessions:page:0', 42, { threadId: 7, chatId: 42 });
  const sessionButtons = f.editOptions.at(-1).reply_markup.inline_keyboard.flat();
  assert.ok(sessionButtons.some(button => button.callback_data === 'topic:closed'));
  assert.equal(sessionButtons.some(button => button.callback_data === 'menu:back'), false);
  await f.callback('menu:projects', 42, { threadId: 7, chatId: 42 });
  const paged = f.editOptions.at(-1).reply_markup.inline_keyboard.flat();
  assert.ok(paged.some(button => button.text === '« Назад' && button.callback_data === 'topic:closed'));

  const unbound = profile();
  unbound.privateTopics = { chatId: 42, ready: false, topics: {} };
  await saveState(unbound);
  await f.bot.handleUpdate({ callback_query: {
    id: 'topic-sessions', data: 'menu:sessions', from: { id: 42 },
    message: { message_id: 8, chat: { id: 42, type: 'private' }, message_thread_id: 7, is_topic_message: true },
  } });
  const detached = f.editOptions.at(-1).reply_markup.inline_keyboard.flat();
  assert.ok(detached.some(button => button.callback_data === 'topic:closed'));
  assert.equal(detached.some(button => button.callback_data === 'menu:back'), false);
});

test('projects: a new project name is consumed only in the topic that asked', async t => {
  let turns = 0;
  const f = await fixture(t, async () => { turns += 1; return { ok: true, text: 'fixture task' }; }, { overlay: false });
  await dirs(f, ['alpha', 'gamma']);
  const before = profile();
  await saveState(before);
  await f.callback('menu:newproject', 42, { threadId: 7, chatId: 42 });
  await send(f, 'stray', 8);
  const end = Date.now() + 1500;
  while (turns < 1 && Date.now() < end) await new Promise(r => setTimeout(r, 5));
  assert.equal(turns, 1);
  assert.equal(await exists(path.join(root(f), 'stray')), false);
  await send(f, 'kept-topic', 7);
  const state = (await loadState()).state;
  assert.equal(state.privateTopics.topics[7].project, 'kept-topic');
  assert.equal(state.privateTopics.topics[7].sessionId, undefined);
  assert.equal(state.activeProject, 'alpha');
  assert.equal(state.privateTopics.topics[8].project, 'alpha');
  assert.equal(await exists(path.join(root(f), 'kept-topic', 'memory')), true);
  assert.equal(f.messageOptions.at(-1).message_thread_id, 7);
});
