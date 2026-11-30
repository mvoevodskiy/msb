/**
 * Production Telegram handlers, bot FIFO, shim and native process protocols.
 * Fake Telegram/Codex/Cursor only. All native IDs and input markers are synthetic.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout} from 'node:timers/promises';
import {fixture} from './helpers/menu-fixture.mjs';
import {runAgentTurn} from '../src/agent/turn.mjs';
import {loadState,updateState} from '../src/state.mjs';
import {switchProviderSession} from '../../../overlay/bot/ext/provider-sessions.mjs';
import {loadStore,setSelectedModel} from '../../../overlay/bot/ext/store.mjs';

const primary = '0199a213-81c0-7800-8aa1-bbab2a035a53';
const oldMemory = 'CODEX-PAST-f831';
const newWork = 'GROK-WORK-8c35';
const grokId = '0299a213-81c0-7800-8aa1-bbab2a035a53';

async function until(read, check) {
  for (const deadline = Date.now()+12000; Date.now()<deadline;) {
    const value = await read();
    if (check(value)) return value;
    await setTimeout(15);
  }
  assert.fail('Timed out awaiting fixture state');
}

async function pilot(t) {
  const f = await fixture(t,runAgentTurn,{runtimeProfile:'jar1'});
  const bin = path.join(f.home,'bin'), native = path.join(f.home,'native-fixture'), profile = path.join(f.home,'fixture-profile');
  await Promise.all([bin,native,profile].map(dir=>fs.mkdir(dir)));
  const shim = fileURLToPath(new URL('../../../overlay/bot/ext/shim/bin/',import.meta.url));
  const guard = new URL('../../../overlay/bot/ext/tests/reference/fixtures/network-deny.mjs',import.meta.url);
  process.env.PATH = [shim,bin,path.dirname(process.execPath),'/usr/bin','/bin'].join(path.delimiter);
  process.env.NODE_OPTIONS = '--import=' + guard.href;
  process.env.CODEX_HOME = profile;
  process.env.CURSOR_API_KEY = 'isolated-fixture';
  await fs.writeFile(path.join(profile,'auth.json'),'{"tokens":{"access_token":"fixture"}}');
  await fs.writeFile(path.join(native,primary),oldMemory);
  await fs.copyFile(new URL('./fixtures/private-topic-codex.mjs',import.meta.url),path.join(bin,'codex'));
  await fs.chmod(path.join(bin,'codex'),0o700);
  const fakeGrok = `#!${process.execPath}
const fs=require('node:fs');
const {join}=require('node:path');
if (!globalThis[Symbol.for('msb.reference.networkBlocked')]) process.exit(99);
const args=process.argv.slice(2);
const id=args.includes('--resume') ? args[args.indexOf('--resume')+1] : ${JSON.stringify(grokId)};
const prompt=args.at(-1), model=args.includes('--model') ? args[args.indexOf('--model')+1] : undefined;
fs.appendFileSync(join(process.env.HOME,'native-fixture','grok-trace'),JSON.stringify({id,prompt,model,resume:args.includes('--resume')})+'\\n');
if (prompt.includes('UNKNOWN-OUTCOME')) process.exit(1);
console.log(JSON.stringify({session_id:id,result:'GROK-DONE-b1e9'}));
`;
  await fs.writeFile(path.join(bin,'agent'),fakeGrok,{mode:0o700});
  await setSelectedModel('cursor','grok-fixture');
  let messageId = 0;
  const creates = [];
  f.bot.api.getMe = async ()=>({username:'PilotDemoBot'});
  f.bot.api.raw = {setMySettings:async()=>true};
  f.bot.api.createForumTopic = async (_chat,name) => { creates.push(name); return {message_thread_id:103}; };
  await updateState(s => {
    s.userId = s.chatId = 42;
    s.privateTopicPilot = true;
    s.privateTopics = {chatId:42,primaryThreadId:101,username:'PilotDemoBot',
      topics:{101:{name:'Сергей',primary:true},102:{name:'Женя'}}};
    return s;
  });
  const address = (threadId,user=42) => ({chat:{id:42,type:'private'},from:{id:user},message_id:++messageId,
    ...(threadId>1?{message_thread_id:threadId,is_topic_message:true}:{})});
  const send = (text,threadId) => f.bot.handleUpdate({message:{...address(threadId),text}});
  const click = (data,threadId,user=42) => f.bot.handleUpdate({callback_query:{id:'callback',data,from:{id:user},message:address(threadId,user)}});
  const buttons = () => f.messageOptions.at(-1)?.reply_markup?.inline_keyboard?.flat() || [];
  const button = text => {
    const match = buttons().find(b=>b.text===text);
    assert.ok(match?.callback_data,JSON.stringify(buttons()));
    return match.callback_data;
  };
  const select = to => updateState(s => {
    switchProviderSession(s,s.extAuthBypass,to);
    s.extAuthBypass = to;
    return s;
  });
  const read = async () => (await loadState()).state.privateTopics;
  const trace = async file => (await fs.readFile(path.join(native,file),'utf8')).trim().split('\n').map(JSON.parse);
  const reply = async pattern => until(()=>f.messages.at(-1),text=>pattern.test(text));
  async function preview(destination,threadId) {
    await send('/sessions',threadId);
    await click(button('Продолжить с ' + destination),threadId);
    return reply(/Справка для темы/);
  }
  async function confirm(threadId) {
    const key = button('Подтвердить перенос');
    await click(key,threadId);
    assert.match(f.messages.at(-1),/подтверждённую справку/);
    return key;
  }
  return {...f,creates,send,click,button,buttons,select,read,trace,reply,preview,confirm,native};
}

test('Codex → Grok → Codex reuses the original thread and sends only the approved delta once', async t => {
  const f = await pilot(t);
  await f.select('cursor');
  const out = await f.preview('Grok',101);
  assert.match(out,new RegExp(oldMemory));
  assert.deepEqual(f.creates,[]);
  assert.equal((await fs.readFile(path.join(f.native,'summary-trace'),'utf8')).trim(),primary);
  assert.equal(await fs.readFile(path.join(f.native,primary),'utf8'),oldMemory);
  const forward = await f.confirm(101);
  await f.click(forward,101);
  assert.deepEqual(f.creates,['Сергей · Grok']);
  assert.equal((await f.read()).topics[103].binding.model,'grok-fixture');

  await f.send(newWork,103);
  await until(f.read,p=>p.transfers['101:cursor']?.phase==='delivered');
  await f.send('Followup in Grok',103);
  await until(f.read,p=>p.topics[103].revision===2);
  const grok = await f.trace('grok-trace');
  assert.deepEqual(grok.map(x=>[x.id,x.model,x.resume]),[[grokId,'grok-fixture',false],[grokId,'grok-fixture',true]]);
  assert.match(grok[0].prompt,new RegExp(oldMemory));
  assert.doesNotMatch(grok[1].prompt,new RegExp(oldMemory));

  await f.select('codex');
  const backPreview = await f.preview('Codex',103);
  assert.match(backPreview,new RegExp(newWork));
  assert.match(backPreview,/GROK-DONE-b1e9/);
  assert.doesNotMatch(backPreview,new RegExp(oldMemory));
  await f.confirm(103);
  assert.deepEqual(f.creates,['Сергей · Grok']);

  await f.send('Continue in the original Codex chat',1);
  await until(f.read,p=>p.transfers['103:codex']?.phase==='delivered');
  assert.match(await fs.readFile(path.join(f.native,primary),'utf8'),new RegExp(newWork));
  assert.equal((await f.read()).topics[101].binding.sessionId,'ext:codex:'+primary);
  assert.equal((await loadState()).state.ccSessionId,'ext:codex:'+primary);
  assert.equal((await loadStore()).sessions.cursor,undefined);
  assert.deepEqual((await f.trace('trace')).map(row=>[row.method,row.threadId]),[['thread/resume',primary]]);
  assert.match(await f.reply(/CODEX-PAST-f831/),/Сессия:.*Сергей/);
  await f.send('Another Codex question',101);
  await until(f.read,p=>p.topics[101].revision===2);
  assert.equal(await fs.readFile(path.join(f.native,primary),'utf8'),'Another Codex question');

  await f.send('/sessions',103);
  await f.click(f.button('Продолжить с Codex'),103);
  assert.match(await f.reply(/пока нет новой работы/),/переноса/);
  await f.send('SECOND-GROK-DELTA-e41',103);
  await until(f.read,p=>p.topics[103].revision===3);
  const nextPreview = await f.preview('Codex',103);
  assert.match(nextPreview,/SECOND-GROK-DELTA-e41/);
  assert.doesNotMatch(nextPreview,new RegExp(newWork));
  await f.confirm(103);
  await f.send('Apply second delta to the same thread',101);
  await until(f.read,p=>p.topics[101].revision===3);
  const nextContext = await fs.readFile(path.join(f.native,primary),'utf8');
  assert.match(nextContext,/SECOND-GROK-DELTA-e41/);
  assert.doesNotMatch(nextContext,new RegExp(newWork));
  assert.equal((await f.read()).topics[101].binding.sessionId,'ext:codex:'+primary);
});

test('an old button is rejected, preview requires confirmation, and uncertain delivery never retries itself', async t => {
  const f = await pilot(t);
  await f.select('cursor');
  await f.send('/sessions',101);
  const stale = f.button('Продолжить с Grok');
  await f.select('codex');
  await f.send('/sessions',101);
  assert.ok(!f.buttons().some(b=>b.text==='Продолжить с Grok'));
  await f.click(stale,101);
  assert.match(f.messages.at(-1),/изменились/);
  await f.select('cursor');
  await f.preview('Grok',101);
  const preview = f.button('Подтвердить перенос');
  await f.click(preview,101,4);
  assert.equal(f.creates.length,0);
  await f.click(f.button('Отмена'),101);
  assert.equal((await f.read()).transfers['101:cursor'].phase,'cancelled');
  await f.click(preview,101);
  assert.equal(f.creates.length,0);
  await f.preview('Grok',101);
  await f.confirm(101);
  await f.send('UNKNOWN-OUTCOME',103);
  await f.reply(/Проверь доставку справки/);
  assert.equal((await f.read()).transfers['101:cursor'].phase,'sending');
  await f.bot.stop();
  await f.bot.start();
  await f.send('Do not replay yet',103);
  await f.reply(/Нужно проверить предыдущий перенос/);
  assert.equal((await f.trace('grok-trace')).length,1);

  await f.send('/sessions',101);
  await f.click(f.button('Проверить перенос в Сергей · Grok'),101);
  await f.click(f.button('Разрешить повтор на следующем сообщении'),101);
  assert.equal((await f.read()).transfers['101:cursor'].phase,'ready');
  await f.send('Explicit retry',103);
  await until(f.read,p=>p.transfers['101:cursor'].phase==='delivered');
  assert.equal((await f.trace('grok-trace')).length,2);
});

test('an unconfigured Cursor model stays on CLI defaults across menu model changes', async t => {
  const f = await pilot(t);
  await f.select('cursor');
  await setSelectedModel('cursor',null);
  await f.preview('Cursor',101);
  await f.confirm(101);
  await f.send('First Cursor default',103);
  await until(f.read,p=>p.topics[103].revision===1);
  assert.equal((await f.read()).topics[103].binding.model,undefined);
  await setSelectedModel('cursor','other-model');
  await f.send('Continue Cursor default',103);
  await until(f.read,p=>p.topics[103].revision===2);
  const calls = await f.trace('grok-trace');
  assert.deepEqual(calls.map(c=>c.model),[undefined,undefined]);
  assert.equal(calls[1].id,calls[0].id);
  assert.equal(calls[1].resume,true);
});
