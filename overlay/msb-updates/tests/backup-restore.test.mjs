import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { backupRestoreRequest, buildBackupRestoreScript } from '../src/ssh/backup-restore.mjs';
import { driveJobs } from '../src/jobs/drive.mjs';
import { createJobService } from '../src/jobs/service.mjs';
import { createClientStore } from '../src/store/clients.mjs';
import { createIntentStore } from '../src/store/intents.mjs';

test('a restore script names one copy and refuses a bad stamp', () => {
  const script = buildBackupRestoreScript({
    kind: 'projects',
    storage: 'local',
    stamp: '2026-11-30T120000Z',
  });
  assert.match(script, /MSB_RESTORE_KIND='projects'/);
  assert.match(script, /MSB_RESTORE_STAMP='2026-11-30T120000Z'/);
  assert.match(script, /MSB_BACKUP_RESTORED/);
  assert.match(script, /\/home\/client\/\.msb\/bot/);
  assert.match(script, /MSB_WORKSPACE_DIR='\/home\/client\/workspace'/);
  assert.equal(backupRestoreRequest({ kind: 'projects' }).stamp, null);
  assert.equal(backupRestoreRequest({ kind: 'nope' }), null);
  assert.throws(() => buildBackupRestoreScript({ kind: 'projects', stamp: 'today' }), /bad restore/);
  const latest = buildBackupRestoreScript({ kind: 'workspace' });
  assert.match(latest, /restoreLatest/);
  assert.doesNotMatch(latest, /MSB_RESTORE_STAMP='/);
});

test('a restore job becomes one intent with the copy stamp', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'msb-restore-'));
  const jobs = createJobService(root);
  const intents = createIntentStore(root);
  const clients = createClientStore(root);
  const installation = await clients.createInstallation({
    owner_tg_user_id: 7,
    origin: 'setup',
    host: '10.0.0.12',
    status: 'ready',
  });
  await jobs.enqueue({
    type: 'backup_restore',
    installation_id: installation.id,
    source: 'manual',
    payload: { kind: 'bot', storage: 'local', stamp: '2026-11-30T120000Z' },
  });
  await driveJobs({ jobs, intents, clients, actorId: 7, graceMs: 0 });
  const all = await intents.listByInstallation(installation.id);
  assert.equal(all.length, 1);
  assert.equal(all[0].type, 'backup_restore');
  assert.equal(all[0].backup_kind, 'bot');
  assert.equal(all[0].backup_stamp, '2026-11-30T120000Z');
  await driveJobs({ jobs, intents, clients, actorId: 7, graceMs: 0 });
  assert.equal((await intents.listByInstallation(installation.id)).length, 1);
  const bad = await jobs.enqueue({
    type: 'backup_restore',
    installation_id: installation.id,
    source: 'manual',
    payload: { kind: 'sideways' },
  });
  await driveJobs({ jobs, intents, clients, actorId: 7, graceMs: 0 });
  const pending = await jobs.listPending();
  assert.equal(pending.some((item) => item.id === bad.id), false);
  assert.equal((await intents.listByInstallation(installation.id)).length, 1);
});
