import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readPortalLimits } from '../update/limits.mjs';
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

test('the next project check reads the portal number', async () => {
  const env = portalEnv();
  let projectsMax = 1;
  const fetchImpl = async () => ({
    ok: true,
    json: async () => ({ limits: { projects_max: projectsMax, file_max_mb: 20, bots_max: 3, backups: null } }),
  });
  await createProjectFiles('alpha', env, fetchImpl);
  await assert.rejects(() => createProjectFiles('beta', env, fetchImpl), /не больше 1 проектов/);
  projectsMax = 5;
  await createProjectFiles('beta', env, fetchImpl);
  const quiet = { ...env, MSB_UPDATES_URL: '', MSB_UPDATES_TOKEN: '' };
  assert.equal(await readPortalLimits(quiet, async () => { throw new Error('called'); }), null);
});

test('a tariff without external copies refuses the cloud upload', async () => {
  const env = portalEnv();
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    return { ok: true, json: async () => ({ limits: { backups: null } }) };
  };
  await assert.rejects(
    () => yandexDestination.store(
      { kind: 'projects', stamp: '2026-11-30T000000Z', dir: env.HOME },
      { env, cfg: { yandex: { token: 'x'.repeat(24) } }, fetch: fetchImpl, archive: env.HOME },
    ),
    /внешних копий нет/,
  );
  assert.deepEqual(calls, ['https://portal.example/v1/service/delivery']);
});
