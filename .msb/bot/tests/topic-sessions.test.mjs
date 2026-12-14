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
import { Bot } from 'grammy';
import { applySessionResult } from '../src/agent/session-result.mjs';
import { loadState, NO_STATE_WRITE, saveState, updateState } from '../src/state.mjs';
import {
  bindTopicPending, clearTopicSession, compactDecision, commandOf, isManagementCommand,
  openTopicsPage, prepareFirstTopicSetup, rankTopicsByActivity, reserveTopicCreate, routeTopicPicks,
  sessionTopicName, topicForSession, touchTopicActivity, withTopicSession,
} from '../src/sessions/topic.mjs';
import { canResumeTopic } from '../src/sessions/topic-scope.mjs';
import { nativeSessionPresent, readTopicTranscriptTail, appendTopicTranscript, transcriptPath } from '../src/telegram/topic-native.mjs';
import {
  forwardParkedToTopic, openRouteCard, resetGeneralParks, ROUTE_CARD_TEXT, ROUTE_FORM_HINT,
} from '../src/telegram/topic-route.mjs';
import { createBot } from '../src/telegram/bot.mjs';
import { createInbox } from '../src/telegram/inbox.mjs';
import { fixture } from './helpers/menu-fixture.mjs';
import { replaceTurnRunner } from './helpers/turn-runner-fixture.mjs';
import { runAgentTurn } from '../src/agent/turn.mjs';

const codex = 'ext:codex:01234567-89ab-cdef-0123-456789abcdef';
const otherCodex = 'ext:codex:11111111-1111-4111-8111-111111111111';
const thirdCodex = 'ext:codex:22222222-2222-4222-8222-222222222222';

async function until(check) {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() >= deadline) assert.fail('Telegram fixture did not finish');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

const topicNamePrompt = 'Как назвать новую тему? Отправь название следующим сообщением.';
const firstTopicNamePrompt = 'Как назвать текущую сессию? Она сохранит историю. Затем я спрошу название второй.';
const newTaskCases = [
  { botId: 'default', input: 'command', ready: true },
  { botId: 'mistrjarvis', input: 'button', ready: true, threadId: 17 },
  { botId: 'mistrjarvis', input: 'command', ready: true, first: true },
  { botId: 'default', input: 'button', ready: false, first: true },
];
function withoutAgentStamps(profile) {
  const copy = structuredClone(profile);
  for (const row of Object.values(copy.topics || {})) {
    assert.ok(row.agentAt === undefined || Number.isFinite(row.agentAt));
    delete row.agentAt;
  }
  return copy;
}

for (const { botId, input, ready, threadId, first } of newTaskCases) test(`private topic: /newtask naming (${botId}, ${input}, ready=${ready}, first=${Boolean(first)})`, async t => {
  const { home, workspace } = await fixture(t);
  process.env.MSB_BOT_ID = botId;
  const username = `fixture_${botId}_bot`;
  const existingTopics = !first ? {
    17: { name: 'Сергей', providerId: 'codex', sessionId: codex },
    18: { name: 'Женя', providerId: 'codex', sessionId: thirdCodex },
  } : {};
  const sessionHistory = [{ id: otherCodex, engine: 'cc', providerId: 'codex', firstPrompt: 'Saved archive fixture' }];
  await saveState({ engine: 'cc', extAuthBypass: 'codex', privateTopicPilot: true, ccSessionId: otherCodex, sessionHistory,
    ...(ready ? { privateTopics: { ready: true, chatId: 42, username, topics: existingTopics } } : {}),
  });
  const botInfo = { id: 99, is_bot: true, first_name: 'Fixture', username };
  const bot = new Bot('42:fixture', { botInfo });
  const calls = [];
  bot.api.config.use(async (_previous, method, payload) => {
    if (method === 'setMyCommands') return { ok: true, result: true };
    calls.push([method, JSON.parse(JSON.stringify(payload))]);
    if (method === 'getMe') return { ok: true, result: botInfo };
    if (method === 'editGeneralForumTopic') return { ok: false, error_code: 400, description: 'Bad Request: TOPIC_ID_INVALID' };
    return { ok: true, result: method === 'createForumTopic'
      ? { message_thread_id: payload.name === 'Начало' ? 21 : 22 } : true };
  });
  createBot({ botToken: '42:fixture', botId, adminId: 42, workspace }, { bot });
  t.after(() => bot.stop());

  const owner = { id: 42, is_bot: false, first_name: 'Owner' };
  const chat = { id: 42, type: 'private' };
  let update = 0;
  const message = thread => ({
    message_id: update, date: 1, chat,
    ...(thread ? { is_topic_message: true, message_thread_id: thread } : {}),
  });
  const send = (text, thread) => bot.handleUpdate({ update_id: ++update,
    message: { ...message(thread), from: owner, text,
      ...(text.startsWith('/') ? { entities: [{ type: 'bot_command', offset: 0, length: text.length }] } : {}) },
  });
  const click = (data, thread) => bot.handleUpdate({ update_id: ++update,
    callback_query: { id: `cb-${update}`, from: owner, chat_instance: 'fixture', data, message: message(thread) },
  });
  if (input === 'button') await click('menu:newtask', threadId);
  else await send('/newtask', threadId);

  assert.deepEqual(calls, [
    ...(input === 'button' ? [['answerCallbackQuery', { callback_query_id: 'cb-1' }]] : []),
    ['sendMessage', { chat_id: 42, ...(threadId ? { message_thread_id: threadId } : {}), text: first ? firstTopicNamePrompt : topicNamePrompt }],
  ]);
  if (threadId) {
    await send('Другой раздел');
    assert.equal(calls.at(-1)[1].text, ROUTE_FORM_HINT);
  }
  await send('Две\nстроки', threadId);
  assert.equal(calls.at(-1)[1].text, 'Отправь название одной строкой длиной от 1 до 128 символов.');
  if (first) {
    await send('Начало', threadId);
    assert.equal(calls.at(-1)[1].text, 'Как назвать вторую сессию?');
    await send('нАчАлО', threadId);
    assert.equal(calls.at(-1)[1].text, 'Укажи другое название для второй сессии.');
  }
  assert.equal(calls.filter(([method]) => method === 'createForumTopic').length, 0);
  assert.equal(calls.filter(([method]) => method === 'setMySettings').length, 0);

  await send('  Макс  ', threadId);
  const names = first ? ['Начало', 'Макс'] : ['Макс'];
  assert.deepEqual(calls.filter(([method]) => method === 'createForumTopic').map(([,args]) => args), names.map(name => ({ chat_id: 42, name })));
  assert.equal(calls.filter(([method]) => method === 'setMySettings').length, ready ? 0 : 1);
  const expectedTopics = [
    ...Object.entries(existingTopics).map(([id, row]) => [{ text: row.name + ' · Codex', url: `https://t.me/${username}/${id}` }]),
    ...(first ? [[{ text: 'Начало · Codex', url: `https://t.me/${username}/21` }]] : []),
    [{ text: 'Макс · Codex', url: `https://t.me/${username}/22` }],
    [{ text: '🆕 Новая тема', callback_data: 'menu:newtask' }],
    [{ text: 'Архив сессий', callback_data: 'topics:archive' }],
  ];
  assert.deepEqual(calls.at(-1), ['sendMessage', {
    chat_id: 42, ...(threadId ? { message_thread_id: threadId } : {}),
    text: 'Темы готовы. Открой нужную беседу.', reply_markup: { inline_keyboard: expectedTopics },
  }]);
  let state = (await loadState()).state;
  // agentAt marks when a topic last ran on its agent (see topicAgent); its value is a clock reading.
  assert.deepEqual(withoutAgentStamps(state.privateTopics), { ready: true, chatId: 42, username,
    ...(first ? { primaryThreadId: 21 } : {}),
    topics: { ...existingTopics,
      ...(first ? { 21: { name: 'Начало', providerId: 'codex', project: null, sessionId: otherCodex } } : {}),
      22: { name: 'Макс', providerId: 'codex', project: null },
    },
  });

  await click('menu:newtask', threadId);
  assert.equal(calls.at(-1)[1].text, topicNamePrompt);
  await send('МАКС', threadId);
  assert.equal(calls.filter(([method]) => method === 'createForumTopic').length, names.length);
  assert.deepEqual(calls.at(-1)[1].reply_markup.inline_keyboard, expectedTopics);

  await send('/sessions');
  const list = calls.at(-1)[1].reply_markup.inline_keyboard.flat();
  assert.ok(list.some(button => button.callback_data === 'topicmove:22'));
  assert.ok(list.some(button => button.callback_data === 'topics:archive'));
  await click('topics:archive', threadId);
  assert.match(calls.at(-1)[1].text, /Saved archive fixture/);
  assert.equal(calls.at(-1)[1].message_thread_id, undefined);
  assert.ok(calls.at(-1)[1].reply_markup.inline_keyboard.flat().some(button => button.callback_data?.startsWith('session:')));
  state = (await loadState()).state;
  assert.equal(state.ccSessionId, otherCodex);
  assert.deepEqual(state.sessionHistory, sessionHistory);
  if (first && ready) {
    const runner = path.join(home, 'paired-topic-peer.cjs');
    const callsFile = path.join(home, 'paired-resume');
    await fs.writeFile(runner, `const fs = require('node:fs');
const args = process.argv.slice(2);
const index = args.indexOf('--resume');
const id = index < 0 ? ${JSON.stringify(thirdCodex)} : args[index + 1];
fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(index < 0 ? null : id) + '\\n');
process.stdin.resume();
process.stdin.on('end', () => {
  console.log(JSON.stringify({type:'system', subtype:'init', provider_id:'codex', session_id:id}));
  console.log(JSON.stringify({type:'result', subtype:'success', session_id:id, result:'paired topic fixture'}));
});`);
    replaceTurnRunner(t, runner);
    for (const id of [21, 22]) assert.equal((await runAgentTurn({
      prompt: 'check topic after setup', telegramTopic: { chatId: 42, threadId: id },
    })).ok, true);
    assert.deepEqual((await fs.readFile(callsFile, 'utf8')).trim().split('\n').map(JSON.parse), [otherCodex, null]);
  }
});

async function firstTopicFixture(t, runTurn) {
  const f = await fixture(t, runTurn);
  const chat = { id: 42, type: 'private' };
  const from = { id: 42 };
  let id = 200;
  const message = (text, threadId) => ({
    text, chat, from, message_id: ++id,
    ...(threadId ? { message_thread_id: threadId, is_topic_message: true } : {}),
  });
  const send = (text, threadId) => f.bot.handleUpdate({ message: message(text, threadId) });
  const click = data => f.bot.handleUpdate({ callback_query: { data, id: 'setup', from, message: message(undefined) } });
  await saveState({ engine: 'cc', extAuthBypass: 'codex', ccSessionId: codex, privateTopicPilot: true,
    privateTopics: { chatId: 42, ready: true, username: 'fixture_bot', topics: {} },
  });
  return { ...f, send, click };
}

test('until the first topic is bound, the chat still admits an ordinary conversation', async t => {
  const turns = [];
  const f = await firstTopicFixture(t, async ({ prompt, telegramTopic }) => {
    turns.push({ prompt, telegramTopic });
    return { ok: true, text: 'ordinary fixture' };
  });
  await f.send('Вопрос до создания тем');
  await until(() => turns.length === 1);
  await until(() => f.messages.some(text => text.includes('ordinary fixture')));
  assert.deepEqual(turns, [{ prompt: 'Вопрос до создания тем', telegramTopic: undefined }]);
  await f.send('/newtask');
  await f.send('Первая');
  await f.send('/sessions');
  await f.send('Вопрос после отмены формы');
  await until(() => turns.length === 2);
  assert.equal(turns[1].prompt, 'Вопрос после отмены формы');
  assert.deepEqual((await loadState()).state.privateTopics.topics, {});
});

test('a rejected second topic is recoverable from /sessions without another primary topic', async t => {
  const f = await firstTopicFixture(t);
  const creates = [];
  f.bot.api.createForumTopic = async (_chat, name, _options, signal) => {
    creates.push(name);
    assert.ok(signal instanceof AbortSignal);
    if (creates.length === 2) throw Object.assign(Error('rejected'), { error_code: 429 });
    return { message_thread_id: creates.length === 1 ? 71 : 72 };
  };
  await f.send('/newtask');
  await f.send('Старая');
  await f.send('Новая');
  assert.match(f.messages.at(-1), /код 429/);
  let profile = (await loadState()).state.privateTopics;
  assert.equal(profile.primaryThreadId, 71);
  assert.equal(profile.topics[71].sessionId, codex);
  assert.deepEqual(profile.firstTopicSetup.map(row => row.name), ['Новая']);
  assert.equal(profile.pending, undefined);

  await f.bot.stop();
  await f.bot.start();
  await f.send('/sessions');
  assert.ok(f.messageOptions.at(-1).reply_markup.inline_keyboard.flat().some(button => button.callback_data === 'topics:continue'));
  await f.click('topics:continue');
  await f.click('topics:continue');
  assert.deepEqual(creates, ['Старая', 'Новая', 'Новая']);
  profile = (await loadState()).state.privateTopics;
  assert.equal(profile.primaryThreadId, 71);
  assert.equal(profile.topics[72].sessionId, undefined);
  assert.equal(profile.firstTopicSetup, undefined);
});

test('an uncertain primary topic is bound before the second name is provisioned', async t => {
  const f = await firstTopicFixture(t);
  const creates = [];
  f.bot.api.createForumTopic = async (_chat, name) => {
    creates.push(name);
    if (name === 'Старая') throw Error('lost response');
    return { message_thread_id: 72 };
  };
  await f.send('/newtask');
  await f.send('Старая');
  await f.send('Новая');
  assert.match(f.messages.at(-1), /\/topicbind Старая/);
  await f.click('topics:continue');
  await f.send('/topicbind Другая', 71);
  assert.deepEqual(creates, ['Старая']);
  assert.equal((await loadState()).state.privateTopics.pending.fields.sessionId, codex);

  await f.send('/topicbind Старая', 71);
  await f.click('topics:continue');
  const { privateTopics } = (await loadState()).state;
  assert.deepEqual(creates, ['Старая', 'Новая']);
  assert.equal(privateTopics.primaryThreadId, 71);
  assert.equal(privateTopics.topics[71].sessionId, codex);
  assert.equal(privateTopics.topics[72].name, 'Новая');
  assert.equal(privateTopics.firstTopicSetup, undefined);
  assert.equal(privateTopics.pending, undefined);
});

test('first setup uses the pinned project and the original parked provider session', () => {
  const state = { engine: 'cc', extAuthBypass: 'cursor', activeProject: 'other', privateTopicPilot: true,
    parkedCcSessions: { codex }, ccSessionId: 'ext:cursor:11111111-1111-4111-8111-111111111111',
  };
  assert.equal(prepareFirstTopicSetup(state, 42, 'Старая', 'Новая', {
    providerId: 'codex', project: 'work', sourceSessionId: codex,
  }), true);
  assert.deepEqual(state.privateTopics.firstTopicSetup, [
    { name: 'Старая', project: 'work', providerId: 'codex', sessionId: codex, primary: true },
    { name: 'Новая', project: 'work', providerId: 'codex' },
  ]);
  assert.equal(reserveTopicCreate(state, 42, { name: 'Посторонняя' }), 'setup_pending');
});

test('private topics: opening a topic page keeps the newest topics reachable', async t => {
  const f = await fixture(t);
  const chat = { id: 42, type: 'private' };
  const topics = Object.fromEntries(Array.from({ length: 9 }, (_, index) => [
    10 + index, { name: `Тема ${index + 1}`, providerId: 'codex' },
  ]));
  await saveState({ privateTopicPilot: true, engine: 'cc', extAuthBypass: 'codex',
    privateTopics: { chatId: 42, ready: true, username: 'fixture_bot', topics },
  });
  await f.bot.handleUpdate({ message: { message_id: 81, from: { id: 42 }, chat, text: '/sessions' } });
  assert.ok(f.messageOptions.at(-1).reply_markup.inline_keyboard.flat().some(button => button.callback_data === 'topicpage:1'));
  await f.bot.handleUpdate({ callback_query: { id: 'page', from: { id: 42 }, data: 'topicpage:1',
    message: { message_id: 82, chat },
  } });
  const second = f.messageOptions.at(-1).reply_markup.inline_keyboard;
  assert.equal(second[0][0].text, 'Тема 9 · Codex');
  assert.ok(second.flat().some(button => button.callback_data === 'topicpage:0'));
  assert.equal(openTopicsPage({ topics }, 0, 18).page, 1);
});

test('messages and compact in a group cannot use the private topic registry', async t => {
  const turns = [];
  const f = await fixture(t, async options => {
    turns.push(options.telegramTopic || options.topicThreadId);
    return { ok: true, text: 'fixture answer' };
  });
  await saveState({ engine: 'cc', extAuthBypass: 'codex', ccSessionId: thirdCodex, privateTopicPilot: true,
    privateTopics: { ready: true, chatId: 42, topics: { 17: { name: 'Personal fixture', providerId: 'codex', sessionId: codex } } },
  });
  const compactions = [];
  f.bot[Symbol.for('msb.compactProvider')] = async snapshot => { compactions.push(snapshot.ccSessionId); return {ok:true}; };
  let id = 300;
  const send = (text, chat) => f.bot.handleUpdate({message:{text, message_id: ++id, chat,
    from:{id:42}, message_thread_id:17}});
  const group = { type: 'supergroup', id: -10042 };
  const privateChat = { type: 'private', id: 42 };
  await send('/compact', group);
  await until(() => compactions.length === 1);
  await until(() => f.edits.some(text => text.includes('Контекст успешно сжат')));
  assert.deepEqual(compactions, [thirdCodex]);
  await updateState(state => ({ ...state, ccSessionId: codex }));
  await send('/compact', group);
  await until(() => f.messages.some(text => text.startsWith('Нет активной CC-сессии')));
  assert.deepEqual(compactions, [thirdCodex]);
  await send('ordinary group text', group);
  await until(() => f.messages.some(text => text.startsWith('fixture answer')));
  assert.deepEqual(turns, [undefined]);
  await assert.rejects(fs.access(transcriptPath(17)), {code:'ENOENT'});
  await send('private topic text', privateChat);
  await until(() => turns.length === 2);
  assert.deepEqual(turns[1], {chatId:42, threadId:17});
  await send('/compact', privateChat);
  await until(() => compactions.length === 2);
  assert.deepEqual(compactions, [thirdCodex, codex]);
});

test('a normal turn never resumes a legacy shared pointer owned by a private topic', async t => {
  const f = await fixture(t);
  const peer = path.join(f.home, 'turn-peer.cjs');
  const called = path.join(f.home, 'resume-flag');
  await fs.writeFile(peer, `const fs = require('node:fs');
const argv = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(called)}, String(argv.includes('--resume')));
process.stdin.resume();
process.stdin.on('end', () => {
  console.log(JSON.stringify({type:'system', subtype:'init', provider_id:'codex', session_id:${JSON.stringify(thirdCodex)}}));
  console.log(JSON.stringify({type:'result', subtype:'success', session_id:${JSON.stringify(thirdCodex)}, result:'ordinary fixture'}));
});`);
  replaceTurnRunner(t, peer);
  await saveState({engine:'cc', extAuthBypass:'codex', ccSessionId:codex, privateTopicPilot:true,
    privateTopics:{chatId:42, topics:{17:{name:'Personal fixture', providerId:'codex', sessionId:codex}}}});
  assert.equal((await runAgentTurn({prompt:'ordinary fixture'})).ok, true);
  assert.equal(await fs.readFile(called, 'utf8'), 'false');
  const {state} = await loadState();
  assert.equal(state.ccSessionId, thirdCodex);
  assert.equal(state.privateTopics.topics[17].sessionId, codex);
  assert.equal((await runAgentTurn({prompt:'ordinary follow-up'})).ok, true);
  assert.equal(await fs.readFile(called, 'utf8'), 'true');
});

test('/compact follows FIFO and resumes the exact legacy topic it was sent in', async t => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const events = [];
  const f = await fixture(t, async ({ prompt, telegramTopic }) => {
    const topicThreadId = telegramTopic?.threadId;
    events.push([prompt, topicThreadId]);
    if (topicThreadId === 101) {
      started.resolve();
      await release.promise;
    }
    return { ok: true, text: 'Done' };
  });
  const profileDir = path.join(f.home, '.codex');
  await fs.mkdir(profileDir);
  const cwd = await fs.realpath(f.workspace);
  await saveState({ ...(await loadState()).state, extAuthBypass: 'cursor', privateTopicPilot: true,
    ccSessionId: 'ext:cursor:33333333-3333-4333-8333-333333333333',
    privateTopics: { ready: true, chatId: 42, primaryThreadId: 101, topics: {
      101: { name: 'Primary', binding: { providerId: 'codex', sessionId: codex, project: null } },
      102: { name: 'Secondary', codexSession: { sessionId: otherCodex, cwd, profileDir: await fs.realpath(profileDir) } },
    } },
  });
  const results = [];
  const statusEdits = [];
  const editMessageText = f.bot.api.editMessageText;
  f.bot.api.editMessageText = (chatId, messageId, text, ...args) => {
    statusEdits.push([messageId, text]);
    return editMessageText(chatId, messageId, text, ...args);
  };
  f.bot[Symbol.for('msb.compactProvider')] = async (snapshot, options) => {
    events.push(['compact', snapshot.ccSessionId]);
    results.push([snapshot.extAuthBypass, await fs.realpath(options.cwd), await options.isCurrent()]);
    return { ok: true };
  };
  let id = 200;
  const send = (text, thread) => f.bot.handleUpdate({ message: { text, message_id: ++id,
    chat: { id: 42, type: 'private' }, from: { id: 42 }, message_thread_id: thread } });
  let receipt;
  try {
    await send('Primary turn', 101);
    await Promise.race([started.promise, new Promise((_, reject) => {
      const timer = setTimeout(() => reject(Error('Primary turn did not start')), 2000);
      timer.unref();
    })]);
    await send('/compact', 102);
    const receiptDeadline = Date.now() + 2500;
    while ((receipt = f.messages.findIndex((text, index) => text === '⏳ в очереди' &&
      f.messageOptions[index].message_thread_id === 102)) < 0 && Date.now() < receiptDeadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.notEqual(receipt, -1);
    await send('Secondary turn', 102);
    assert.deepEqual(events, [['Primary turn', 101]]);
  } finally {
    release.resolve();
  }
  const deadline = Date.now() + 2500;
  while (events.length < 3 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(events, [['Primary turn', 101], ['compact', otherCodex], ['Secondary turn', 102]]);
  assert.deepEqual(results, [['codex', cwd, true]]);
  assert.deepEqual(statusEdits.filter(([id]) => id === receipt + 1).map(([, text]) => text),
    ['🗜️ Сжимаю контекст...', '🗜️ Контекст успешно сжат. Жду команду.']);
  const { state } = await loadState();
  assert.equal(state.privateTopics.topics[101].sessionId, codex);
  assert.equal(state.privateTopics.topics[102].sessionId, otherCodex);
});

async function legacyProfile(t, { flag = true } = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'msb-legacy-topics-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const env = { HOME: home, MSB_BOT_ID: 'default', MSB_RUNTIME_PROFILE: 'jar1' };
  const state = {
    engine: 'cc', extAuthBypass: 'cursor', privateTopicPilot: flag, activeProject: 'other',
    ccSessionId: 'ext:cursor:33333333-3333-4333-8333-333333333333',
    parkedCcSessions: { codex }, note: 'retain unrelated state',
    privateTopics: { chatId: 42, primaryThreadId: 11, topics: {
      11: { name: 'Primary', primary: true },
      22: { name: 'Current pilot', binding: { providerId: 'codex', sessionId: otherCodex, project: null } },
      33: { name: 'Early pilot', codexSession: { sessionId: thirdCodex } },
      44: { name: 'Cleared in pilot', binding: { providerId: 'codex', project: null }, codexSession: { sessionId: thirdCodex } },
      55: { name: 'Already converted', providerId: 'codex', binding: { providerId: 'codex', sessionId: otherCodex } },
    } },
  };
  const file = await saveState(state, env);
  return { env, state, file };
}

test('legacy .iia topics expose their own IDs when the currently selected provider is different', async t => {
  const f = await legacyProfile(t);
  const before = await fs.readFile(f.file, 'utf8');
  const { state } = await loadState(f.env);
  const topics = state.privateTopics.topics;
  assert.equal(topics[11].sessionId, codex);
  assert.equal(topics[22].providerId, 'codex');
  assert.equal(topics[22].project, null);
  assert.equal(topics[22].sessionId, otherCodex);
  assert.equal(topics[33].sessionId, thirdCodex);
  assert.equal(topics[44].sessionId, undefined);
  assert.equal(topics[55].sessionId, undefined);
  assert.equal(topicForSession(state, otherCodex)?.threadId, 22);
  assert.equal(state.ccSessionId, f.state.ccSessionId);
  assert.equal(state.note, f.state.note);
  assert.equal(await fs.readFile(f.file, 'utf8'), before);
});

test('clearing a converted topic and restarting does not restore a legacy ID', async t => {
  const f = await legacyProfile(t);
  const initial = (await loadState(f.env)).state;
  assert.equal(initial.privateTopics.topics[22].sessionId, otherCodex);
  await updateState(state => {
    assert.equal(clearTopicSession(state, 22), true);
    return state;
  }, f.env);
  const { state } = await loadState(f.env);
  assert.equal(topicForSession(state, otherCodex), null);
  assert.equal(state.privateTopics.topics[22].binding.sessionId, otherCodex);
  assert.equal(state.privateTopics.topics[22].providerId, 'codex');
  assert.equal(state.privateTopics.topics[33].sessionId, thirdCodex);
});

test('an opted-out profile keeps its legacy topic rows as stored', async t => {
  const f = await legacyProfile(t, { flag: false });
  const { state } = await loadState(f.env);
  assert.deepEqual(state.privateTopics, f.state.privateTopics);
});

test('a pilot resume uses the saved workspace and rejects duplicate IDs or changed physical scope', async t => {
  const f = await legacyProfile(t);
  const cwd = await fs.realpath(f.env.HOME);
  const native = path.join(cwd, 'codex');
  await fs.mkdir(native);
  const env = { ...f.env, CODEX_HOME: native };
  const { state } = await loadState(env);
  const row = state.privateTopics.topics[22];
  Object.assign(row.binding, { cwd, profileDir: native });
  const selected = withTopicSession(state, row);
  assert.equal(selected.ccSessionId, otherCodex);
  assert.equal(selected.extAuthBypass, 'codex');
  assert.equal(selected.activeProject, undefined, 'explicit null means workspace');
  assert.equal(await canResumeTopic(selected, row, 22, cwd, env), true);
  assert.equal(await canResumeTopic(selected, row, 22, native, env), false);
  assert.equal(await canResumeTopic(selected, row, 22, cwd, { ...env, CODEX_HOME: cwd }), false);
  state.privateTopics.topics[33].sessionId = row.sessionId;
  assert.equal(await canResumeTopic(selected, row, 22, cwd, env), false);
});

test('a result from another native ID cannot replace a pinned topic session', () => {
  const state = {
    engine: 'cc', extAuthBypass: 'codex', ccSessionId: codex, privateTopicPilot: true,
    privateTopics: { chatId: 42, topics: { 7: { name: 'fixture', providerId: 'codex', sessionId: codex } } },
  };
  applySessionResult(state, {
    snapshot: state,
    result: { sessionId: otherCodex, providerId: 'codex', spawned: true, sessionIdObserved: true },
    prompt: 'fixture',
    topic: { chatId: 42, threadId: 7, sessionId: codex, providerId: 'codex' },
  });
  assert.equal(state.privateTopics.topics[7].sessionId, codex);
  assert.equal(state.ccSessionId, codex);
});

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
  assert.equal(isManagementCommand('/projects'), false);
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

test('a topic records its native session without replacing the shared session', () => {
  const state = {
    engine: 'cc', extAuthBypass: 'codex', ccSessionId: otherCodex, privateTopicPilot: true,
    sessionHistory: [],
    privateTopics: { chatId: 1, topics: { 7: { name: 'Оплата', generation: 2 } } },
  };
  const result = {
    sessionId: codex, providerId: 'codex', spawned: true, sessionIdObserved: true, isError: false,
    usage: { input_tokens: 3 }, context: { contextTokens: 80, contextWindow: 100 }, model: 'gpt',
  };
  const saved = applySessionResult(state, {
    snapshot: { ...state, ccSessionId: undefined }, reservation: null, result, prompt: 'привет', signal: undefined,
    topic: { chatId: 1, threadId: 7, generation: 2, providerId: 'codex', project: 'pay' },
  });
  assert.equal(saved.privateTopics.topics[7].sessionId, codex);
  assert.equal(saved.privateTopics.topics[7].providerId, 'codex');
  assert.equal(saved.privateTopics.topics[7].project, 'pay');
  assert.equal(saved.ccSessionId, otherCodex);
  assert.equal(saved.sessionHistory[0].id, codex);
});

test('a late result from an old chat cannot update the current private registry', () => {
  const state = { engine: 'cc', extAuthBypass: 'codex', privateTopicPilot: true,
    privateTopics: { chatId: 42, topics: { 7: { name: 'Fixture', generation: 2 } } } };
  const before = structuredClone(state);
  const result = { sessionId: codex, providerId: 'codex', spawned: true, sessionIdObserved: true };
  assert.equal(applySessionResult(state, { snapshot: state, result, prompt: 'fixture',
    topic: { chatId: 24, threadId: 7, generation: 2, providerId: 'codex' } }), NO_STATE_WRITE);
  assert.deepEqual(state, before);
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

test('a lost topic create stays pending until /topicbind names it', () => {
  const state = { privateTopicPilot: true, engine: 'cc' };
  const fields = { name: 'Оплата', placeholder: true };
  assert.equal(reserveTopicCreate(state, 7, fields), 'reserved');
  assert.equal(reserveTopicCreate(state, 7, { name: 'Другая' }), 'pending');
  assert.deepEqual(bindTopicPending(state, 4, 'другая'), { ok: false });
  const bound = bindTopicPending(state, 4, 'оплата');
  assert.equal(bound.ok, true);
  assert.equal(state.privateTopics.topics[4].name, 'Оплата');
  assert.equal(state.privateTopics.pending, undefined);
});

test('a carried topic keeps the handoff text and not the source session', () => {
  const state = { privateTopicPilot: true, engine: 'cc', privateTopics: { chatId: 7, topics: {} } };
  const fields = { name: 'Оплата продолжение', transcriptPending: true, handoff: 'черновик', sessionId: 'must-not-stick' };
  delete fields.sessionId;
  assert.equal(reserveTopicCreate(state, 7, fields), 'reserved');
  const bound = bindTopicPending(state, 9, fields.name);
  assert.equal(bound.handoff, 'черновик');
  assert.equal(state.privateTopics.topics[9].sessionId, undefined);
  assert.equal(state.privateTopics.topics[9].transcriptPending, true);
});

test('an empty topic is listed before anyone writes in it', () => {
  const profile = { username: 'bot', topics: {
    3: { name: 'Пустая', placeholder: true },
    8: { name: 'Живая', sessionId: 'ext:codex:01234567-89ab-cdef-0123-456789abcdef' },
  } };
  const page = openTopicsPage(profile, 0);
  assert.equal(page.total, 2);
  assert.deepEqual(page.rows.map(row => row.name), ['Пустая', 'Живая']);
});

test('route picks put the freshest topic first and fill five slots', () => {
  const profile = { topics: {
    11: { name: 'A', lastActiveAt: 10 },
    12: { name: 'B', lastActiveAt: 50 },
    13: { name: 'C', lastActiveAt: 40 },
    14: { name: 'D', lastActiveAt: 30 },
    15: { name: 'E', lastActiveAt: 20 },
    16: { name: 'F', lastActiveAt: 5 },
  } };
  assert.deepEqual(rankTopicsByActivity(profile).map(row => row.name), ['B', 'C', 'D', 'E', 'A', 'F']);
  const { picks, total } = routeTopicPicks(profile, 5);
  assert.equal(total, 6);
  assert.deepEqual(picks.map(row => row.name), ['B', 'C', 'D', 'E', 'A']);
  const card = openRouteCard(profile);
  assert.equal(card.text, ROUTE_CARD_TEXT);
  assert.deepEqual(card.keyboard.inline_keyboard, [
    [{ text: 'B', callback_data: 'topicroute:12' }],
    [{ text: 'C', callback_data: 'topicroute:13' }, { text: 'D', callback_data: 'topicroute:14' }],
    [{ text: 'E', callback_data: 'topicroute:15' }, { text: 'A', callback_data: 'topicroute:11' }],
    [
      { text: 'Другие темы', callback_data: 'topics:route-more' },
      { text: 'Новая тема', callback_data: 'topics:route-new' },
    ],
  ]);
  const state = { privateTopics: { topics: { 7: { name: 'Живая' } } } };
  assert.equal(touchTopicActivity(state, 7, 123), true);
  assert.equal(state.privateTopics.topics[7].lastActiveAt, 123);
});

test('private topics: General ingress parks and routes into the chosen topic', async t => {
  resetGeneralParks();
  t.after(() => resetGeneralParks());
  const turns = [];
  const f = await fixture(t, async ({ prompt, telegramTopic }) => {
    turns.push({ prompt, threadId: telegramTopic?.threadId });
    return { ok: true, text: 'routed fixture' };
  });
  await saveState({
    engine: 'cc',
    extAuthBypass: 'codex',
    privateTopicPilot: true,
    ccSessionId: codex,
    privateTopics: {
      ready: true,
      chatId: 42,
      username: 'fixture_bot',
      topics: {
        17: { name: 'Тема 1', providerId: 'codex', sessionId: codex, lastActiveAt: 200 },
        18: { name: 'Тема 2', providerId: 'codex', sessionId: otherCodex, lastActiveAt: 100 },
        19: { name: 'Тема 3', providerId: 'codex', sessionId: thirdCodex, lastActiveAt: 50 },
      },
    },
  });
  const chat = { id: 42, type: 'private' };
  const from = { id: 42 };
  let id = 300;
  await f.bot.handleUpdate({ message: { text: 'из списка', chat, from, message_id: ++id } });
  const pickerId = f.messages.length;
  assert.equal(f.messages.at(-1), ROUTE_CARD_TEXT);
  assert.deepEqual(f.messageOptions.at(-1).reply_markup.inline_keyboard[0],
    [{ text: 'Тема 1', callback_data: 'topicroute:17' }]);
  assert.deepEqual(f.messageOptions.at(-1).reply_markup.inline_keyboard.at(-1),
    [{ text: 'Новая тема', callback_data: 'topics:route-new' }]);
  await f.bot.handleUpdate({
    callback_query: { id: 'route', data: 'topicroute:18', from, message: { chat, from, message_id: pickerId } },
  });
  await until(() => turns.length === 1);
  assert.ok(f.deleted.includes(301) && f.deleted.includes(pickerId));
  assert.deepEqual(f.forwards, [{
    chatId: 42, fromChatId: 42, messageId: 301, options: { message_thread_id: 18 },
  }]);
  assert.deepEqual(turns[0], { prompt: 'из списка', threadId: 18 });
  assert.equal((await loadState()).state.privateTopics.topics[18].lastActiveAt > 100, true);
});

test('lobby routing forwards the parked message into the chosen topic', async () => {
  const calls = [];
  const api = {
    forwardMessage: async (chatId, fromChatId, messageId, options) => {
      calls.push({ chatId, fromChatId, messageId, options });
      return { message_id: 9, message_thread_id: options.message_thread_id };
    },
  };
  const placed = await forwardParkedToTopic(api, { chat: { id: 7 }, message_id: 15 }, 44);
  assert.equal(placed.ok, true);
  assert.deepEqual(calls, [{ chatId: 7, fromChatId: 7, messageId: 15, options: { message_thread_id: 44 } }]);
  const failed = await forwardParkedToTopic({
    forwardMessage: async () => { throw Object.assign(new Error('protected'), { error_code: 400 }); },
  }, { chat: { id: 7 }, message_id: 15 }, 44);
  assert.deepEqual(failed, { ok: false, reason: 'forward_rejected' });
});

test('a queued compact is not merged into the dialogue', async () => {
  const seen = [];
  const inbox = createInbox({
    run: async entry => { seen.push(entry.compact ? 'compact' : entry.text); },
    status: () => {},
    cancel: () => {},
  });
  const ctx = { chat: { id: 1 }, message: { message_thread_id: 3, text: 'привет' } };
  inbox.push({ ctx, text: 'привет', voice: false });
  inbox.push({ ctx, compact: true, text: '', voice: false });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual(seen, ['привет', 'compact']);
});

test('a topic transcript keeps the dialogue and returns its tail', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'msb-topic-text-'));
  const env = { HOME: root, MSB_BOT_ID: 'topic-test' };
  await appendTopicTranscript(12, 'первый', 'ответ', env);
  const tail = await readTopicTranscriptTail(12, env);
  assert.match(tail, /первый/);
  assert.match(tail, /ответ/);
});
