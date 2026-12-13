import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readTariffLimits, refreshTariff } from '../update/limits.mjs';
import { createProjectFiles } from '../../projects/files.mjs';
import { yandexDestination } from '../../backup/destinations/yandex.mjs';

function portalEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'msb-limits-'));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  return {
    ...process.env,
    HOME: root,
    MSB_WORKSPACE_DIR: workspace,
    MSB_UPDATES_URL: 'https://portal.example',
    MSB_UPDATES_TOKEN: 'tok',
  };
}

function delivery(limits) {
  return {
    ok: true,
    json: async () => ({ limits }),
  };
}

test('a project check reads the saved tariff and does not call the portal', async () => {
  const env = portalEnv();
  let projectsMax = 1;
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return delivery({ projects_max: projectsMax, file_max_mb: 20, bots_max: 3, backups: null });
  };
  const first = new Date('2026-12-05T00:00:00Z');
  assert.equal((await refreshTariff(env, fetchImpl, first)).updated, true);
  await createProjectFiles('alpha', env);
  await assert.rejects(() => createProjectFiles('beta', env), /не больше 1 проектов/);
  assert.equal(calls, 1);
  projectsMax = 5;
  assert.equal((await refreshTariff(env, fetchImpl, new Date(first.getTime() + 30 * 60 * 1000))).updated, false);
  assert.equal(calls, 1);
  assert.equal((await refreshTariff(env, fetchImpl, new Date(first.getTime() + 60 * 60 * 1000))).updated, true);
  await createProjectFiles('beta', env);
  assert.equal(calls, 2);
  const quiet = portalEnv();
  quiet.MSB_UPDATES_URL = '';
  quiet.MSB_UPDATES_TOKEN = '';
  assert.equal(await readTariffLimits(quiet), null);
  assert.deepEqual(await refreshTariff(quiet, async () => { throw new Error('called'); }), { updated: false });
});

test('a failed portal answer leaves the saved tariff in place', async () => {
  const env = portalEnv();
  const at = new Date('2026-12-05T00:00:00Z');
  await refreshTariff(env, async () => delivery({ projects_max: 5, file_max_mb: 50 }), at);
  const later = new Date(at.getTime() + 2 * 60 * 60 * 1000);
  assert.equal((await refreshTariff(env, async () => { throw new Error('down'); }, later)).updated, false);
  assert.equal((await refreshTariff(env, async () => ({ ok: false, json: async () => ({}) }), later)).updated, false);
  assert.equal((await readTariffLimits(env)).projects_max, 5);
  assert.equal((await readTariffLimits(env)).file_max_mb, 50);
});

test('a tariff without external copies refuses the cloud upload without calling the portal', async () => {
  const env = portalEnv();
  await refreshTariff(env, async () => delivery({ backups: null }), new Date('2026-12-05T00:00:00Z'));
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    return { ok: true, json: async () => ({}) };
  };
  await assert.rejects(
    () => yandexDestination.store(
      { kind: 'projects', stamp: '2026-11-30T000000Z', dir: env.HOME },
      { env, cfg: { yandex: { token: 'x'.repeat(24) } }, fetch: fetchImpl, archive: env.HOME },
    ),
    /внешних копий нет/,
  );
  assert.deepEqual(calls, []);
});
