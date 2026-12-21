/** Topic sessions: one native session per agent per topic, scoped to its project set and cwd. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyTopicAttachment, bindTopicResult, clearTopicSession, topicAgent, topicNativeSession, topicProjects,
  topicSessionScope, withTopicSession } from '../src/sessions/topic.mjs';

const CURSOR = 'ext:cursor:11111111-1111-4111-8111-111111111111';
const GROK = 'ext:grok:22222222-2222-4222-8222-222222222222';
const base = row => ({ engine: 'cc', privateTopicPilot: true, extAuthBypass: 'cursor',
  privateTopics: { chatId: 42, topics: { 7: row } } });

test('a topic keeps its agent until the owner switches after it last ran', () => {
  const row = { name: 't', providerId: 'cursor', sessionId: CURSOR, agentAt: 100 };
  assert.equal(topicAgent({ extAuthBypass: 'grok', agentSwitchedAt: 50 }, row), 'cursor', 'switch before the topic ran');
  assert.equal(topicAgent({ extAuthBypass: 'grok', agentSwitchedAt: 150 }, row), 'grok');
  assert.equal(topicAgent({ extAuthBypass: 'grok' }, { name: 'n' }), 'grok', 'a new topic takes the current agent');
});

test('switching agents back and forth keeps each agent its own session', () => {
  const state = base({ name: 't', providerId: 'cursor', sessionId: CURSOR, agentAt: 1, project: null });
  const topic = { chatId: 42, threadId: 7, generation: 0 };
  state.extAuthBypass = 'grok';
  state.agentSwitchedAt = 2;
  const onGrok = withTopicSession(state, state.privateTopics.topics[7]);
  assert.deepEqual([onGrok.extAuthBypass, onGrok.ccSessionId], ['grok', undefined], 'grok starts its own session');
  assert.equal(bindTopicResult(state, { ...topic, providerId: 'grok', scope: 's', at: 3 }, { sessionId: GROK, providerId: 'grok' }), true);
  const row = state.privateTopics.topics[7];
  assert.deepEqual(row.nativeSessions, { cursor: { sessionId: CURSOR, scope: null } });
  assert.deepEqual([row.providerId, row.sessionId, row.sessionScope], ['grok', GROK, 's']);
  state.extAuthBypass = 'cursor';
  state.agentSwitchedAt = 4;
  const back = withTopicSession(state, row);
  assert.deepEqual([back.extAuthBypass, back.ccSessionId], ['cursor', CURSOR], 'the parked cursor session resumes');
  assert.equal(bindTopicResult(state, { ...topic, providerId: 'cursor', scope: 's2', at: 5 }, { sessionId: CURSOR, providerId: 'cursor' }), true);
  assert.deepEqual(row.nativeSessions, { grok: { sessionId: GROK, scope: 's' } });
  assert.equal(topicNativeSession(row, 'grok').sessionId, GROK);
});

test('a reset drops every agent session of the topic', () => {
  const state = base({ name: 't', providerId: 'grok', sessionId: GROK, sessionScope: 's', nativeSessions: { cursor: { sessionId: CURSOR } } });
  clearTopicSession(state, 7);
  const row = state.privateTopics.topics[7];
  assert.equal(row.sessionId, undefined);
  assert.equal(row.nativeSessions, undefined);
  assert.equal(topicNativeSession(row, 'cursor'), null);
});

test('scope differs by project set and working directory, not by attachment order', () => {
  const a = topicSessionScope({ projects: ['p', 'x', 'y'], cwd: '/w/p' });
  assert.equal(a, topicSessionScope({ projects: ['p', 'y', 'x'], cwd: '/w/p' }));
  assert.notEqual(a, topicSessionScope({ projects: ['p', 'x'], cwd: '/w/p' }));
  assert.notEqual(a, topicSessionScope({ projects: ['p', 'x', 'y'], cwd: '/w/q' }));
});

test('a topic attaches and detaches secondary projects', () => {
  const state = base({ name: 't', project: 'site' });
  assert.equal(applyTopicAttachment(state, 7, 'crm'), true);
  assert.equal(applyTopicAttachment(state, 7, 'site'), false, 'the primary is not attached twice');
  assert.deepEqual(topicProjects(state.privateTopics.topics[7]), ['site', 'crm']);
  applyTopicAttachment(state, 7, 'crm', false);
  assert.equal(state.privateTopics.topics[7].attachedProjects, undefined);
  assert.equal(applyTopicAttachment(state, 9, 'crm'), false);
});

test('a legacy row without per-agent records still resumes its own session', () => {
  const row = { name: 'old', providerId: 'cursor', sessionId: CURSOR };
  const state = withTopicSession({ extAuthBypass: 'cursor' }, row);
  assert.equal(state.ccSessionId, CURSOR);
  assert.deepEqual(topicNativeSession(row, 'cursor'), { sessionId: CURSOR, scope: null });
});

test('an actual agent switch is stamped in the provider store', async () => {
  const fs = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const { loadStore, setActive } = await import('../src/providers/store.mjs');
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'msb-switch-'));
  const env = { MSB_BOT_ID: 'default', HOME: home };
  await setActive('cursor', env, home);
  const first = (await loadStore(env, home)).switchedAt;
  assert.ok(Number.isFinite(first));
  await setActive('cursor', env, home);
  assert.equal((await loadStore(env, home)).switchedAt, first, 'the same agent is not a switch');
});

test('returning to a parked provider keeps resume and receives only this topic tail',async t=>{
  const fs=await import('node:fs/promises');
  const os=await import('node:os');
  const path=await import('node:path');
  const {setActive}=await import('../src/providers/store.mjs');
  const {writeTopicHandoff}=await import('../src/telegram/topic-native.mjs');
  const {currentTopicState,topicContinuation}=await import('../src/sessions/topic-continuation.mjs');
  const HOME=await fs.mkdtemp(path.join(os.tmpdir(),'topic-switch-'));
  t.after(()=>fs.rm(HOME,{recursive:true,force:true}));
  const env={HOME,MSB_BOT_ID:'default'};
  const row={providerId:'grok',sessionId:GROK,agentAt:1,nativeSessions:{cursor:{sessionId:CURSOR}}};
  const state=base(row);
  await setActive('cursor',env,HOME);
  await writeTopicHandoff(7,'last decision',env);
  await writeTopicHandoff(8,'unrelated',env);
  const address={chatId:42,threadId:7};
  const current=await currentTopicState(state,address,env);
  assert.equal(current.ccSessionId,CURSOR);
  assert.match(await topicContinuation(row,'cursor',CURSOR,address,env),/last decision$/);
  assert.equal(await topicContinuation(row,'grok',GROK,address,env),'');
  assert.equal(await topicContinuation(row,'cursor',CURSOR,null,env),'');
});
