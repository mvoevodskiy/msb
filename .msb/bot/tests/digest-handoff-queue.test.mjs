import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { handoffDeps } from '../src/digest/apply.mjs';
import { deliverPackage, takeArrivalPrefix, takeThreadPrefix } from '../src/digest/handoff.mjs';
import { packageText } from '../src/digest/policy.mjs';

const thread = 15;
const pkg = (id, claim) => ({ id, kind: 'idea', sourceBot: 'default', sourceTopic: 'Источник',
  why: 'Опора', claim, destThreadId: thread });

async function fixture(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'digest-handoff-queue-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const env = { HOME: home, MSB_BOT_ID: 'default', MSB_RUNTIME_PROFILE: 'msb' };
  const sent = [];
  const deps = handoffDeps({ sendMessage: async (_, text) => sent.push(text) }, 42, env);
  return { env, sent, deliver: item => deliverPackage(item, deps) };
}

test('two deliveries to an existing topic reach its next turn together in delivery order', async t => {
  const { env, sent, deliver } = await fixture(t);
  const first = pkg('aaaaaaaa', 'Первое действие');
  const second = pkg('bbbbbbbb', 'Второе действие');
  const texts = [first, second].map(packageText);
  assert.equal(await deliver(first), true);
  assert.equal(await deliver(second), true);
  assert.deepEqual(sent, texts);
  assert.equal(await takeThreadPrefix(thread, env), texts.join('\n\n'));
  assert.equal(await takeThreadPrefix(thread, env), '');
});

test('a retried pending delivery appears once, and an explicit transfer after consumption is available again', async t => {
  const { env, deliver } = await fixture(t);
  const first = pkg('aaaaaaaa', 'Первое действие');
  const second = pkg('bbbbbbbb', 'Второе действие');
  await deliver(first);
  await deliver(second);
  await deliver(first);
  assert.equal(await takeThreadPrefix(thread, env), [first, second].map(packageText).join('\n\n'));
  await deliver(first);
  assert.equal(await takeThreadPrefix(thread, env), packageText(first));
});

test('a legacy plaintext prefix stays ahead of new deliveries and is consumed once', async t => {
  const { env, deliver } = await fixture(t);
  const dir = path.join(env.HOME, '.msb', 'bots', 'default', 'digest', 'thread');
  await fs.mkdir(dir, { recursive: true });
  const legacy = 'Сохранённый контекст\n\nиз старой версии';
  await fs.writeFile(path.join(dir, thread + '.txt'), legacy + '\n');
  const next = pkg('bbbbbbbb', 'Второе действие');
  await deliver(next);
  assert.equal(await takeThreadPrefix(thread, env), legacy + '\n\n' + packageText(next));
  assert.equal(await takeThreadPrefix(thread, env), '');
});

test('two general-chat handoffs are preserved until the next turn', async t => {
  const { env, deliver } = await fixture(t);
  const first = { ...pkg('aaaaaaaa', 'Первое действие'), destThreadId: null };
  const second = { ...pkg('bbbbbbbb', 'Второе действие'), destThreadId: null };
  await deliver(first);
  await deliver(second);
  assert.equal(await takeArrivalPrefix(env), [first, second].map(packageText).join('\n\n'));
  assert.equal(await takeArrivalPrefix(env), '');
});

test('concurrent deliveries and turns consume each pending context exactly once', async t => {
  const { env, deliver } = await fixture(t);
  const items = ['Первая', 'Вторая', 'Третья', 'Четвёртая'].map((claim, i) => pkg(String(i), claim));
  await deliver(items[0]);
  const take = () => takeThreadPrefix(thread, env);
  const reads = [take(), take()];
  const writes = items.slice(1).map(deliver);
  reads.push(take());
  await Promise.all(writes);
  reads.push(take());
  const received = (await Promise.all(reads)).join('\n\n');
  for (const item of items) assert.equal(received.split(packageText(item)).length - 1, 1);
  assert.equal(await take(), '');
});
