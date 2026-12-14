/** An approved delegated task runs in a new topic of the receiving bot. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { runDelegatedTask, NO_TOPICS_NOTE } from '../src/bots/delegation-poller.mjs';
import { delegationTopicName, parseDelegationMarkers } from '../src/bots/delegation.mjs';

const record = { id: 'r', from: 'personal', to: 'main', task: '## Лендинг\nСделай лендинг акции', project: 'site' };

test('a new topic named after the task, bound to the project, task as the first message', async () => {
  const sent = [];
  const created = [];
  const runs = [];
  const api = { sendMessage: async (...args) => { sent.push(args); } };
  const out = await runDelegatedTask('ЗАДАНИЕ', record, {
    api, state: { privateTopicPilot: true, engine: 'cc', privateTopics: { chatId: 42, topics: {} } },
    createTopic: async (_api, chatId, fields) => { created.push([chatId, fields]); return 77; },
    projectExists: async name => name === 'site',
    run: async opts => { runs.push(opts); return { ok: true, text: 'готово' }; },
  });
  assert.deepEqual(created, [[42, { name: 'От personal: Лендинг', project: 'site' }]]);
  assert.deepEqual(sent[0], [42, 'ЗАДАНИЕ', { message_thread_id: 77 }]);
  assert.deepEqual(runs[0].telegramTopic, { chatId: 42, threadId: 77 });
  assert.equal(runs[0].autonomy, undefined);
  assert.deepEqual(out.topic, { chatId: 42, threadId: 77 });
});

test('an unknown project is not bound; without topics the task runs in the shared chat and says so', async () => {
  let fields;
  await runDelegatedTask('x', { ...record, project: 'nope' }, { api: { sendMessage: async () => {} },
    state: { privateTopicPilot: true, engine: 'cc', privateTopics: { chatId: 42 } },
    createTopic: async (_a, _c, f) => { fields = f; return 5; }, projectExists: async () => false, run: async () => ({ ok: true, text: '' }) });
  assert.equal(fields.project, null);
  const runs = [];
  const out = await runDelegatedTask('x', record, { api: {}, state: {}, run: async opts => { runs.push(opts); return { ok: true, text: 't' }; } });
  assert.equal(runs[0].autonomy, true);
  assert.equal(out.note, NO_TOPICS_NOTE);
});

test('a marker may name the receiver project; topic names are short', () => {
  assert.deepEqual(parseDelegationMarkers('[ЗАДАЧА ДЛЯ: main; проект: site]\nтекст\n[/ЗАДАЧА]').tasks, [{ to: 'main', task: 'текст', project: 'site' }]);
  assert.ok(delegationTopicName({ from: 'a', task: 'x'.repeat(200) }).length <= 80);
});
