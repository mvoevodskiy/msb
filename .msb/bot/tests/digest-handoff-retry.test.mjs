import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { applyIncoming, deliverHere, handoffDeps } from '../src/digest/apply.mjs';
import { applyInbox, enqueueHandoff, inboxDir, takeThreadPrefix } from '../src/digest/handoff.mjs';
import { packageText } from '../src/digest/policy.mjs';

const item = { id: 'deadbeef', kind: 'idea', sourceBot: 'default', sourceTopic: 'Логистика',
  claim: 'Сверить график поставок', why: 'Изменились сроки', destThreadId: 15 };

async function profile(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'msb-handoff-retry-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  return { HOME: home, MSB_BOT_ID: 'default', MSB_RUNTIME_PROFILE: 'msb' };
}

function failFirstSend() {
  const threads = [];
  return {
    threads,
    async sendMessage(_chat, _text, options) {
      threads.push(options.message_thread_id);
      if (threads.length === 1) throw new Error('synthetic send error');
    },
  };
}

test('a local handoff retries the notice without injecting already consumed context', async t => {
  const env = await profile(t);
  const api = failFirstSend();
  assert.equal(await deliverHere(item, api, 42, env), false);
  assert.equal(await takeThreadPrefix(15, env), packageText(item));
  assert.deepEqual(await applyIncoming(api, 42, env), [item.id]);
  assert.equal(await takeThreadPrefix(15, env), '');
  assert.deepEqual(api.threads, [15, 15]);
  // A fresh click is a new delivery, even if this item was transferred earlier.
  assert.equal(await deliverHere(item, api, 42, env), true);
  assert.equal(await takeThreadPrefix(15, env), packageText(item));
});

test('a legacy queued request retries its notice in the topic already created', async t => {
  const env = await profile(t);
  const dir = inboxDir(env);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, item.id + '.json'), JSON.stringify({ ...item, destThreadId: null, create: true }));
  const api = failFirstSend();
  let created = 0;
  const deps = { ...handoffDeps(api, 42, env), createTopic: async () => 25 + ++created };
  await assert.rejects(applyInbox(env, deps), /synthetic send error/);
  assert.deepEqual(await applyInbox(env, deps), [item.id]);
  assert.equal(created, 1);
  assert.deepEqual(api.threads, [26, 26]);
});

test('two queued transfers of the same board item keep their respective destinations', async t => {
  const env = await profile(t);
  await enqueueHandoff('default', item, env);
  await enqueueHandoff('default', { ...item, destThreadId: 16 }, env);
  const api = { sendMessage: async () => {} };
  assert.deepEqual(await applyIncoming(api, 42, env), [item.id, item.id]);
  for (const threadId of [15, 16]) {
    assert.equal(await takeThreadPrefix(threadId, env), packageText(item));
  }
});
