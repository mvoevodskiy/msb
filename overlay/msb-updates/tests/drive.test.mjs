import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { driveJobs } from '../src/jobs/drive.mjs';
import { createJobService } from '../src/jobs/service.mjs';
import { buildDataWipeScript } from '../src/ssh/bot-install.mjs';
import { createClientStore } from '../src/store/clients.mjs';
import { createIntentStore } from '../src/store/intents.mjs';

function dir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'msb-drive-'));
}

async function world() {
  const root = dir();
  return {
    jobs: createJobService(root),
    intents: createIntentStore(root),
    clients: createClientStore(root),
  };
}

test('a job does not start a second intent while the first is still open', async () => {
  const { jobs, intents, clients } = await world();
  const installation = await clients.createInstallation({
    owner_tg_user_id: 7,
    origin: 'setup',
    host: '10.0.0.8',
    status: 'ready',
  });
  const job = await jobs.enqueue({
    type: 'system_reinstall',
    installation_id: installation.id,
    source: 'manual',
    confirm: true,
  });
  const intent = await intents.create({
    type: 'system_setup',
    tg_user_id: 7,
    host: '10.0.0.8',
    installation_id: installation.id,
  });
  await intents.setStatus(intent.id, 'queued');
  await driveJobs({ jobs, intents, clients, actorId: 7, graceMs: 0 });
  const linked = await jobs.listLinked(intent.id);
  assert.equal(linked.length, 1);
  assert.equal(linked[0].id, job.id);
  assert.equal(linked[0].status, 'running');
  const again = await intents.listByInstallation(installation.id);
  assert.equal(again.length, 1);
  await intents.setStatus(intent.id, 'done');
  const done = await intents.get(intent.id);
  if (done.status === 'done') await jobs.complete(job.id, { intent_id: intent.id });
  assert.equal((await jobs.listPending()).length, 0);
  await driveJobs({ jobs, intents, clients, actorId: 7, graceMs: 0 });
  assert.equal((await intents.listByInstallation(installation.id)).length, 1);
});

test('a job without an intent becomes one intent, and a second pass does not add another', async () => {
  const { jobs, intents, clients } = await world();
  const installation = await clients.createInstallation({
    owner_tg_user_id: 7,
    origin: 'setup',
    host: '10.0.0.9',
    status: 'ready',
  });
  const job = await jobs.enqueue({
    type: 'bot_remove',
    installation_id: installation.id,
    source: 'manual',
    confirm: true,
  });
  await driveJobs({ jobs, intents, clients, actorId: 7, graceMs: 60_000 });
  assert.equal((await intents.listByInstallation(installation.id)).length, 0);
  assert.equal((await jobs.listPending()).some((item) => item.id === job.id), true);
  await driveJobs({ jobs, intents, clients, actorId: 7, graceMs: 0 });
  const created = await intents.listByInstallation(installation.id);
  assert.equal(created.length, 1);
  assert.equal(created[0].type, 'bot_remove');
  assert.equal((await jobs.listLinked(created[0].id))[0].id, job.id);
  await driveJobs({ jobs, intents, clients, actorId: 7, graceMs: 0 });
  assert.equal((await intents.listByInstallation(installation.id)).length, 1);
});

test('an old finished intent does not close a new job, and a tariff job stays out of SSH', async () => {
  const { jobs, intents, clients } = await world();
  const installation = await clients.createInstallation({
    owner_tg_user_id: 7,
    origin: 'setup',
    host: '10.0.0.10',
    status: 'ready',
  });
  const old = await intents.create({
    type: 'bot_install',
    tg_user_id: 7,
    host: '10.0.0.10',
    installation_id: installation.id,
  });
  await intents.setStatus(old.id, 'done');
  const job = await jobs.enqueue({
    type: 'bot_install',
    installation_id: installation.id,
    source: 'manual',
  });
  const tariff = await jobs.enqueue({
    type: 'tariff_activate',
    installation_id: installation.id,
    source: 'manual',
    payload: { tariff_id: 'start', period_end: '2026-12-30T00:00:00.000Z' },
  });
  await driveJobs({ jobs, intents, clients, actorId: 7, graceMs: 0 });
  const all = await intents.listByInstallation(installation.id);
  assert.equal(all.length, 2);
  assert.equal(all.filter((item) => item.type === 'bot_install' && item.status !== 'done').length, 1);
  const pending = await jobs.listPending();
  assert.equal(pending.some((item) => item.id === job.id), false);
  assert.equal(pending.some((item) => item.id === tariff.id), true);
});

test('a data wipe removes bot data and does not install again', () => {
  const script = buildDataWipeScript();
  assert.match(script, /rm -rf \/home\/client\/\.msb\/bots/);
  assert.match(script, /MSB_DATA_WIPED/);
  assert.doesNotMatch(script, /bootstrap\/install\.sh/);
  assert.doesNotMatch(script, /rm -rf \/home\/client\/workspace/);
});

test('wiping data and recreating a server each become one intent', async () => {
  const { jobs, intents, clients } = await world();
  const installation = await clients.createInstallation({
    owner_tg_user_id: 7,
    origin: 'setup',
    host: '10.0.0.11',
    provider_server_id: 'vm-1',
    platform_account_id: 'acct_1',
    status: 'ready',
  });
  await jobs.enqueue({
    type: 'data_wipe',
    installation_id: installation.id,
    source: 'manual',
    confirm: true,
  });
  await jobs.enqueue({
    type: 'server_recreate',
    installation_id: installation.id,
    source: 'manual',
    confirm: true,
  });
  await driveJobs({ jobs, intents, clients, actorId: 7, graceMs: 0 });
  const all = await intents.listByInstallation(installation.id);
  assert.deepEqual(all.map((item) => item.type).sort(), ['data_wipe', 'server_recreate']);
  assert.equal(all.find((item) => item.type === 'server_recreate').platform_account_id, 'acct_1');
  await driveJobs({ jobs, intents, clients, actorId: 7, graceMs: 0 });
  assert.equal((await intents.listByInstallation(installation.id)).length, 2);
});
