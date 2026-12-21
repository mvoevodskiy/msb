import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {saveState} from '../src/state.mjs';
import {actionRoot,botRoot} from '../src/paths.mjs';
import {setSelectedModel} from '../src/providers/store.mjs';
import {savedPromptPlan} from '../src/autonomy/prompt-policy.mjs';
import {runSavedPrompt} from '../src/autonomy/prompt-turn.mjs';
import {promptRegistrationReady} from '../src/autonomy/prompt-registration.mjs';

test('compatible scheduled text uses one stateless request and respects provider switch',async t=>{
  const HOME=await fs.mkdtemp(path.join(os.tmpdir(),'saved-api-'));
  t.after(()=>fs.rm(HOME,{recursive:true,force:true}));
  const env={HOME,MSB_BOT_ID:'default',OPENAI_COMPAT_API_KEY:'fixture-key',OPENAI_COMPAT_BASE_URL:'https://fixture.invalid/v1'};
  const state={engine:'cc',extAuthBypass:'openai'};
  const action={id:'sample',capability:'none',task:{provider:'codex',model:'old-gpt',kind:'prompt',prompt:'Write a short quiz'}};
  const plan=savedPromptPlan(action,state,env);
  assert.deepEqual(plan?.tools,[]);
  for(const patch of [{helpers:true},{shell:true},{team:[{}]}])
    assert.equal(savedPromptPlan({...action,task:{...action.task,...patch}},state,env),undefined);
  await fs.mkdir(actionRoot(env),{recursive:true});
  await saveState(state,env);
  await setSelectedModel('openai','local-model',env,HOME);
  assert.equal(await promptRegistrationReady('openai',null,env),true);
  let calls=0;
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    calls++;
    assert.equal(url,'https://fixture.invalid/v1/chat/completions');
    const body=JSON.parse(options.body);
    assert.equal(body.model,'local-model');
    assert.equal(body.tools,undefined);
    assert.ok(options.signal);
    assert.match(body.messages.at(-1).content,/short quiz/);
    return Response.json({choices:[{message:{content:'Quiz'}}],usage:{prompt_tokens:9,completion_tokens:2}});
  });
  const run=()=>runSavedPrompt(action,plan,{signal:new AbortController().signal,isCurrent:async()=>true},env);
  const result=await run();
  assert.equal(result.text,'Quiz');
  assert.equal(result.tokensIn,9);
  assert.equal(result.tokensOut,2);
  await assert.rejects(fs.access(path.join(botRoot(env),'openai-sessions')),{code:'ENOENT'});
  await saveState({...state,extAuthBypass:'cursor'},env);
  assert.notEqual((await run()).status,'ok');
  assert.equal(calls,1);
});

test('Telegram registration and scheduler preserve the text-only boundary',async t=>{
  const {reminderFixture,marker}=await import('./helpers/reminder-registration-fixture.mjs');
  const {updateState}=await import('../src/state.mjs');
  const f=await reminderFixture(t,{output:marker({trigger:{kind:'once',at:'+15m'},
    task:{kind:'prompt',prompt:'Придумай три вопроса для викторины.'}})});
  process.env.OPENAI_COMPAT_API_KEY='test-key';
  process.env.OPENAI_COMPAT_BASE_URL='https://fixture.invalid/v1';
  await setSelectedModel('openai','local-model');
  await updateState(s=>({...s,extAuthBypass:'openai'}));
  await f.request('Через 15 минут придумай три вопроса');
  assert.match(await f.final(),/Только текст задания/);
  const [entry]=await f.records();
  assert.equal(entry.task.provider,undefined);
  assert.equal(entry.task.textOnly,true);
  assert.deepEqual(savedPromptPlan(entry,{engine:'cc',extAuthBypass:'codex',authMode:'subscription',hasSubscriptionAuth:true},{},true).tools,[]);
  assert.equal(entry.capability,'none');
  assert.equal(savedPromptPlan(entry,{engine:'cc',extAuthBypass:'cursor'},{},false,true),undefined);
  await setSelectedModel('openai','new-model');
  let called=0;
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    assert.equal(JSON.parse(options.body).model,'new-model');
    called++;
    return Response.json({choices:[{message:{content:'quiz answer'}}]});
  });
  f.setTime(Date.parse(entry.trigger.at));
  await f.scheduler().tickNow();
  assert.equal(called,1);
  assert.ok(f.messages.some(text=>text.includes('quiz answer')));
});
