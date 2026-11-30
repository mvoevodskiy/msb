/**
 * Real createBot middleware with a temporary profile and a fake Telegram API.
 * No network, real accounts or real topic edits. Native resume is covered by
 * [private-topic-sessions](./private-topic-sessions.test.mjs).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fixture } from './helpers/menu-fixture.mjs';
import { loadState, updateState } from '../src/state.mjs';
import { createTopicManager } from '../src/telegram/private-topics.mjs';
import { createPlanActions } from '../src/telegram/plan-actions.mjs';
import { createInbox } from '../src/telegram/inbox.mjs';
import { trySessionOperation } from '../src/agent/session-operation.mjs';
import { switchProviderSession } from '../../../overlay/bot/ext/provider-sessions.mjs';

async function pilot(t, runTurn) {
  const f = await fixture(t, runTurn);
  await updateState(s => ({ ...s, chatId: 42, userId: 42, privateTopicPilot: true }));
  const changes = [], creates = [];
  let messageId = 0;
  const api = f.bot.api;
  api.getMe = async () => ({ username: 'PilotDemoBot', allows_users_to_create_topics: true });
  api.raw = { setMySettings: async fields => { changes.push(fields); return true; } };
  api.createForumTopic = async (_chat, name) => { creates.push(name); return { message_thread_id: 100 + creates.length }; };
  const ctx = (id = 1) => ({ chat: { type: 'private', id: 42 }, from: { id: 42 }, message_id: ++messageId,
    ...(id > 1 ? { message_thread_id: id, is_topic_message: true } : {}) });
  const send = (text, threadId) => f.bot.handleUpdate({ message: { ...ctx(threadId), text } });
  const click = (data, threadId) => f.bot.handleUpdate({ callback_query: { id: 'q', from: { id: 42 }, data, message: ctx(threadId) } });
  return { ...f, api, changes, creates, send, click };
}
const setUp = async f => { await f.click('menu:newtask'); await f.send('Север'); await f.send('Юг'); };

test('one ordinary chat until the second session is named; links survive reload and repeats', async t => {
  const f = await pilot(t);
  const before = (await loadState()).state.ccSessionId;
  await f.send('/topics'); assert.match(f.messages.at(-1), /Пока здесь одна/);
  await f.click('menu:newtask'); await f.send('Север');
  assert.equal(f.changes.length, 0);
  await f.send('Север'); assert.match(f.messages.at(-1), /другое название/);
  await f.send('Юг');
  assert.deepEqual(f.creates, ['Север', 'Юг']);
  assert.deepEqual(f.changes, [{ has_topics_enabled: true, allows_users_to_create_topics: false, has_topic_sidebar: true }]);
  const state = (await loadState()).state;
  assert.equal(state.ccSessionId, before); assert.equal(state.privateTopics.primaryThreadId, 101);
  assert.deepEqual(state.privateTopics.before, {has_topics_enabled:false,has_topic_sidebar:false,allows_users_to_create_topics:true});
  await f.send('/sessions', 102);
  const kb = f.messageOptions.at(-1).reply_markup.inline_keyboard;
  assert.deepEqual(kb.slice(0,2), [[{text:'Север · Codex',url:'https://t.me/PilotDemoBot/101'}],[{text:'Юг · Codex',url:'https://t.me/PilotDemoBot/102'}]]);
  assert.ok(!kb.flat().some(b=>b.callback_data==='topics:archive'));
  await f.send('/sessions',101);
  assert.ok(f.messageOptions.at(-1).reply_markup.inline_keyboard.flat().some(b=>b.callback_data==='topics:archive'));
  await f.click('menu:newtask',102); await f.send('юг',102);
  assert.equal(f.creates.length,2);
  await f.send('/newtask',101); await f.send('Запад',101);
  assert.equal(f.creates.length,3); assert.equal((await loadState()).state.ccSessionId,before);
});

test('uncertain create cannot duplicate a Telegram topic and is repairable in the actual thread', async t => {
  const f = await pilot(t);
  let n = 0;
  f.api.createForumTopic = async () => { if (++n === 2) throw Error('response lost'); return {message_thread_id:101}; };
  await setUp(f);
  assert.match(f.messages.at(-1), /мог создать/);
  await f.click('topics:continue'); assert.equal(n,2);
  await f.send('/topicbind Другая',102); assert.match(f.messages.at(-1),/не совпадают/);
  await f.send('/topicbind Юг',102); assert.match(f.messages.at(-1),/привязана/);
  await f.click('topics:continue');
  const p=(await loadState()).state.privateTopics;
  assert.equal(n,2); assert.equal(p.request,undefined); assert.equal(p.topics[102].name,'Юг');
});

test('a definite rejection can be retried after process restart without recreating the primary', async t => {
  const f=await pilot(t);
  const actual=f.api.createForumTopic;
  f.api.createForumTopic=async (chat,name,...args)=>{
    if (name==='Юг') throw Object.assign(Error('rejected'),{error_code:429});
    return actual(chat,name,...args);
  };
  await setUp(f); assert.match(f.messages.at(-1),/429/);
  f.api.createForumTopic=actual;
  const p=await createTopicManager(f.api)(42,null,null);
  assert.deepEqual(f.creates,['Север','Юг']); assert.equal(p.primaryThreadId,101);
});

test('wizard input, provider admission and stop stay in the selected topic', async t => {
  let entered,resolveTurn,finished,signal;
  const started=new Promise(r=>{entered=r;});
  const gate=new Promise(r=>{resolveTurn=r;});
  const done=new Promise(r=>{finished=r;});
  const f=await pilot(t,async opts=>{signal=opts.signal;entered(opts);await gate;finished();return {ok:true,text:'готово'};});
  t.after(()=>resolveTurn());
  await setUp(f);await f.send('/newtask',101);
  await f.send('Обычное поручение во второй беседе',102);
  const opts=await started;assert.deepEqual(opts.telegramTopic,{chatId:42,threadId:102});
  assert.equal(opts.bootstrapScope,undefined);
  await f.send('Запад',101);assert.deepEqual(f.creates,['Север','Юг','Запад']);
  await f.send('/stop',101);assert.equal(signal.aborted,false);
  await f.send('/stop',102);assert.equal(signal.aborted,true);
  resolveTurn();await done;
  await f.send('Вход в неизвестной теме',999);assert.match(f.messages.at(-1),/ещё не привязана/);
});

test('a group /start leaves the owner’s registered private topics isolated', async t => {
  const f = await pilot(t);
  await setUp(f);
  const ownerSession = (await loadState()).state.ccSessionId;
  await updateState(s => {
    s.privateTopics.topics[102].codexSession = { sessionId: 'ext:codex:2299a213-81c0-7800-8aa1-bbab2a035a53' };
    return s;
  });
  const groupId = -10042;
  await f.bot.handleUpdate({ message: { message_id: 3042, text: '/start',
    chat: { id: groupId, type: 'supergroup' }, from: { id: 42 } } });
  assert.equal((await loadState()).state.chatId, groupId);

  await f.send('/clear', 102);
  let { state } = await loadState();
  assert.equal(state.ccSessionId, ownerSession);
  assert.equal(state.privateTopics.topics[102].codexSession, undefined);
  await f.send('/sessions', 102);
  assert.deepEqual(f.messageOptions.at(-1).reply_markup.inline_keyboard.slice(0, 2), [
    [{ text: 'Север · Codex', url: 'https://t.me/PilotDemoBot/101' }],
    [{ text: 'Юг · Codex', url: 'https://t.me/PilotDemoBot/102' }],
  ]);
  await f.send('/newtask', 102);
  await f.send('Запад', 102);
  ({ state } = await loadState());
  assert.equal(state.privateTopics.topics[103].name, 'Запад');
  assert.equal(state.chatId, groupId);
  assert.equal(state.ccSessionId, ownerSession);
});

test('new topic pins provider and project chosen when the wizard starts', async t => {
  const f = await pilot(t);
  await updateState(s => ({ ...s, activeProject: 'work' }));
  const primary = (await loadState()).state.ccSessionId;
  await f.click('menu:newtask');
  await f.send('Север');
  await updateState(s => ({ ...s, activeProject: 'other', extAuthBypass: 'cursor', ccSessionId: undefined,
    parkedCcSessions: { ...s.parkedCcSessions, codex: primary } }));
  await f.send('Юг');
  const { topics } = (await loadState()).state.privateTopics;
  assert.deepEqual(topics[101].binding, { providerId: 'codex', project: 'work', sessionId: primary });
  assert.deepEqual(topics[102].binding, { providerId: 'codex', project: 'work' });
});

test('General identifies the primary session while replies stay at their original Telegram destinations', async t => {
  const f = await pilot(t, async ({telegramTopic}) => ({ ok: true, text: `Ответ из теста ${telegramTopic.threadId}` }));
  const send = f.api.sendMessage;
  function replyFrom(threadId) {
    const {promise, resolve} = Promise.withResolvers();
    f.api.sendMessage = async (chatId, text, options, signal) => {
      const sent = await send(chatId, text, options, signal);
      if (text.includes(`Ответ из теста ${threadId}`)) resolve({text, options});
      return sent;
    };
    return f.send('Обычное поручение', threadId).then(() => promise);
  }
  const notice = /Сессия: <a href="https:\/\/t\.me\/PilotDemoBot\/101">Север<\/a> · ответ в общей ленте/;
  assert.doesNotMatch((await replyFrom(1)).text, notice, 'a bot with one chat has no alias');
  await setUp(f);

  const general = await replyFrom(1);
  assert.match(general.text, notice);
  assert.equal(general.options.message_thread_id, undefined);
  for (const threadId of [101, 102]) {
    const reply = await replyFrom(threadId);
    assert.doesNotMatch(reply.text, notice);
    assert.equal(reply.options.message_thread_id, threadId);
  }
});

test('a failed menu edit sends the replacement to the pressed private topic', async t => {
  const f = await pilot(t);
  await setUp(f);
  const attempts = [];
  f.api.editMessageText = async (_chat, _id, _text, options) => {
    attempts.push(options);
    throw Error('fixture Telegram edit unavailable');
  };
  for (const data of ['menu:back', 'settings:conn']) {
    await f.click(data, 102);
    assert.equal(f.messageOptions.at(-1).message_thread_id, 102, data);
    assert.equal(attempts.at(-1).message_thread_id, undefined, data);
  }
});

test('an overlay-handled callback in a named topic preserves a General wizard', async t => {
  const f = await pilot(t);
  await setUp(f);
  await f.send('/newtask');
  await f.click('menu:settings', 102);
  await f.send('Запад');
  assert.deepEqual(f.creates, ['Север', 'Юг', 'Запад']);
});

test('a pending plan comment in each topic consumes only its own reply', async () => {
  const calls=[];
  const p=createPlanActions({enqueue:(ctx,text)=>calls.push([ctx.message.message_thread_id,text])});
  const base={chat:{id:42},from:{id:42},reply:async()=>{},api:{editMessageReplyMarkup:async()=>{}}};
  const click=thread=>p.callback({...base,callbackQuery:{data:'plan:comment',message:{message_id:thread,message_thread_id:thread}}});
  const text=thread=>({...base,message:{message_thread_id:thread}});
  await click(101);await click(102);assert.equal(await p.consumeComment(text(103),'x'),false);
  assert.equal(await p.consumeComment(text(102),'юг'),true);assert.equal(await p.consumeComment(text(101),'север'),true);
  assert.deepEqual(calls.map(c=>c[0]),[102,101]);
});

test('stopping one topic retains a forwarded batch in its sibling', async () => {
  const timers = [], delivered = [];
  let release;
  const done = new Promise(resolve => { release = resolve; });
  const inbox = createInbox({
    run: async entry => { delivered.push(entry.items.map(item => item.text)); release(); },
    status: async () => {}, cancel: async () => {},
    setTimer(fn) { const timer = { fn, stopped: false }; timers.push(timer); return timer; },
    clearTimer(timer) { if (timer) timer.stopped = true; },
  });
  const ctx = id => ({chat:{id:42}, message:{message_thread_id:id, forward_origin:{type:'user'}}});
  inbox.push({ctx:ctx(101), text:'первая подборка'}); inbox.push({ctx:ctx(102), text:'вторая подборка'});
  assert.ok(inbox.clear(entry => entry.ctx.message.message_thread_id === 101));
  assert.equal(inbox.isCollecting(ctx(102)),true);
  for (const timer of timers) if (!timer.stopped) timer.fn();
  await done;
  assert.deepEqual(delivered,[['вторая подборка']]);
  await inbox.shutdown();
});

async function untilCompact(predicate) {
  for (let remaining = 400; remaining > 0; remaining--) {
    if (predicate()) return;
    await setTimeout(5);
  }
  assert.fail('Timed out waiting for private-topic compaction');
}

async function fixtureCodexProfile(f) {
  process.env.CODEX_HOME = path.join(f.home,'codex-profile');
  await fs.mkdir(process.env.CODEX_HOME);
}

test('while a sibling works, compact waits in FIFO and completes in the named primary topic', async t => {
  const firstStarted = Promise.withResolvers(), finishFirst = Promise.withResolvers();
  const compactStarted = Promise.withResolvers(), finishCompact = Promise.withResolvers();
  t.after(() => { finishFirst.resolve(); finishCompact.resolve(); });
  const events = [];
  const f = await pilot(t, async ({prompt,telegramTopic}) => {
    events.push([prompt,telegramTopic.threadId]);
    if (telegramTopic.threadId === 102) {
      firstStarted.resolve();
      await finishFirst.promise;
    }
    return {ok:true,text:'fixture reply'};
  });
  await fixtureCodexProfile(f);
  await setUp(f);
  const before = (await loadState()).state;
  const calls = [];
  f.api.editMessageText = async (chatId,id,text) => { f.edits.push(text); calls.push(['edit',chatId,id,text]); };
  f.api.sendChatAction = async (chatId,action,options) => { calls.push(['typing',chatId,options.message_thread_id,action]); };
  f.bot[Symbol.for('msb.compactProvider')] = async (state, {isCurrent}) => {
    events.push(['compact',state.ccSessionId]);
    assert.equal(await isCurrent(),true);
    compactStarted.resolve();
    await finishCompact.promise;
    return {ok:true};
  };
  await f.send('work in Ivan',102);
  await firstStarted.promise;
  const receiptIndex = f.messages.length;
  await f.send('/compact',101);
  await untilCompact(() => f.messages.length > receiptIndex);
  assert.equal(f.messages[receiptIndex],'⏳ в очереди');
  assert.equal(f.messageOptions[receiptIndex].message_thread_id,101);
  assert.deepEqual(f.messageOptions[receiptIndex].reply_markup.inline_keyboard,[]);
  await f.send('next in Sergey',101);
  assert.deepEqual(events,[['work in Ivan',102]]);
  await updateState(state => {
    switchProviderSession(state,'codex','cursor');
    state.extAuthBypass = 'cursor';
    return state;
  });
  finishFirst.resolve();
  await untilCompact(() => events.length === 2);
  await compactStarted.promise;
  assert.deepEqual(events,[['work in Ivan',102],['compact',before.ccSessionId]]);
  finishCompact.resolve();
  await untilCompact(() => events.length === 3);
  assert.deepEqual(events[2],['next in Sergey',101]);
  const receiptId = receiptIndex + 1;
  assert.deepEqual(calls.filter(row => row[0]==='edit' && row[2]===receiptId).map(row => row[3]),
    ['🗜️ Сжимаю контекст...','🗜️ Контекст успешно сжат. Жду команду.']);
  assert.ok(calls.some(row => row[0]==='typing' && row[2]===101));
  const after = (await loadState()).state;
  assert.equal(after.extAuthBypass,'cursor');
  assert.equal(after.parkedCcSessions.codex,before.ccSessionId);
  assert.equal(after.privateTopics.topics[101].binding.sessionId,before.ccSessionId);
});

test('a queued compact cannot modify a primary session reset while it was waiting', async t => {
  const entered = Promise.withResolvers(), finish = Promise.withResolvers();
  t.after(() => finish.resolve());
  const f = await pilot(t,async () => { entered.resolve(); await finish.promise; return {ok:true,text:'fixture reply'}; });
  await fixtureCodexProfile(f);
  await setUp(f);
  let compactions = 0;
  f.bot[Symbol.for('msb.compactProvider')] = async () => { compactions++; return {ok:true}; };
  await f.send('work in the sibling',102);
  await entered.promise;
  await f.send('/compact',101);
  await untilCompact(() => f.messages.at(-1)==='⏳ в очереди');
  await f.send('/clear',1);
  finish.resolve();
  await untilCompact(() => f.edits.some(text => text.includes('сжатие не запускалось')));
  assert.equal(compactions,0);
  assert.equal((await loadState()).state.privateTopics.topics[101].binding.sessionId,undefined);
});

test('a topic compact waits for a background lease and General can cancel that wait', async t => {
  const f = await pilot(t);
  await fixtureCodexProfile(f);
  await setUp(f);
  let compactions = 0;
  f.bot[Symbol.for('msb.compactProvider')] = async () => { compactions++; return {ok:true}; };

  const first = trySessionOperation();
  assert.ok(first);
  t.after(first);
  await f.send('/compact',101);
  await untilCompact(() => f.messages.at(-1)==='⏳ в очереди');
  assert.equal(compactions,0);
  first();
  await untilCompact(() => f.edits.includes('🗜️ Контекст успешно сжат. Жду команду.'));
  assert.equal(compactions,1);

  const second = trySessionOperation();
  assert.ok(second);
  t.after(() => second());
  const before = f.messages.length;
  await f.send('/compact',101);
  await untilCompact(() => f.messages.length > before && f.messages.at(-1)==='⏳ в очереди');
  await f.send('/stop',1);
  await untilCompact(() => f.edits.includes('Моя остановочка ✋🏽⛔️'));
  second();
  await f.send('next after cancellation',101);
  await untilCompact(() => f.messages.some(text => text.startsWith('fixture')));
  assert.equal(compactions,1);
});

test('General can cancel a queued compact before its target state finishes loading', async t => {
  const entered = Promise.withResolvers(), finish = Promise.withResolvers();
  const loading = Promise.withResolvers(), read = Promise.withResolvers();
  t.after(() => { finish.resolve(); read.resolve(); });
  const f = await pilot(t,async () => { entered.resolve(); await finish.promise; return {ok:true,text:'fixture reply'}; });
  await fixtureCodexProfile(f);
  await setUp(f);
  let compactions = 0, stateReads = 0;
  f.bot[Symbol.for('msb.compactProvider')] = async () => { compactions++; return {ok:true}; };
  await f.send('work in the sibling',102);
  await entered.promise;

  const readFile = fs.readFile.bind(fs);
  const {file} = await loadState();
  t.mock.method(fs,'readFile',async (name,...args) => {
    if (name === file && ++stateReads === 2) {
      loading.resolve();
      await read.promise;
    }
    return readFile(name,...args);
  });
  const command = f.send('/compact',101);
  await loading.promise;
  await f.send('/stop',1);
  assert.ok(f.messages.includes('Моя остановочка ✋🏽⛔️'));
  read.resolve();
  await command;
  finish.resolve();
  await f.send('next after cancelling the queued command',101);
  await untilCompact(() => f.messages.filter(text => text.startsWith('fixture reply')).length === 2);
  assert.equal(compactions,0);
});
