import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createServer } from '../src/api/server.mjs';
import { loadConfig } from '../src/config.mjs';
import { createClientStore } from '../src/store/clients.mjs';
import { backupRemoteCommand, createInstallationOps, RESTART_COMMAND } from '../src/portal/installation-ops.mjs';

const TOKEN = 'yandex-oauth-token-should-not-appear';

test('remote backup command accepts only the backup verbs', () => {
  const command = backupRemoteCommand(['run', 'workspace']);
  assert.match(command, /node \/home\/client\/\.msb\/bot\/src\/backup\/cli\.mjs run workspace$/);
  assert.throws(() => backupRemoteCommand(['run', 'workspace;id']), /Некорректный параметр/);
  assert.match(RESTART_COMMAND, /bot-ctl\.sh restart/);
});

test('crm restarts the installation and does not keep the cloud token', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msb-ops-'));
  const clients = createClientStore(dir);
  await clients.upsertFromTelegram({ id: 7, username: 'ivan', first_name: 'Иван' });
  const installation = await clients.createInstallation({
    owner_tg_user_id: 7,
    owner_name: 'Иван',
    origin: 'setup',
    host: '203.0.113.10',
    status: 'ready',
  });
  const calls = [];
  const ops = createInstallationOps({
    async run(record, options) {
      calls.push({ id: record.id, ...options });
      if (options.command.includes('save-yandex')) {
        assert.equal(options.stdin, TOKEN);
        assert.doesNotMatch(options.command, /yandex-oauth/);
        return { ok: true, stdout: '{"ok":true,"connected":true}\n', stderr: '' };
      }
      if (options.command.startsWith('systemctl')) {
        return { ok: true, stdout: 'msb-bot@default.service loaded active running\n', stderr: '' };
      }
      if (options.command.includes(' status')) {
        return {
          ok: true,
          stdout: `${JSON.stringify({
            ok: true,
            destination: 'local',
            localRoot: '/home/client/backups',
            yandex: false,
            gdrive: false,
            latest: { projects: null, workspace: '2026-11-25T070800Z', bot: null },
          })}\n`,
          stderr: '',
        };
      }
      return { ok: true, stdout: '', stderr: '' };
    },
  });
  const server = createServer({
    config: loadConfig({
      MSB_UPDATES_DATA: dir,
      CRM_LOGIN: 'operator',
      CRM_PASSWORD: 'crm-secret-value',
      PUBLIC_BASE_URL: 'http://127.0.0.1',
    }),
    clients,
    auth: { resolveBearer: async () => null, hasScope: () => false },
    releases: {},
    intents: {},
    worker: {},
    ops,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const logged = await fetch(`${base}/crm/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'login=operator&password=crm-secret-value',
      redirect: 'manual',
    });
    const cookie = logged.headers.get('set-cookie').split(';')[0];
    const service = await fetch(`${base}/crm/installations/${installation.id}/service`, { headers: { cookie } });
    const serviceHtml = await service.text();
    assert.equal(service.status, 200);
    assert.match(serviceHtml, /Перезапустить бота/);
    assert.match(serviceHtml, /msb-bot@default/);
    assert.match(serviceHtml, /2026-11-25T070800Z/);
    const csrf = serviceHtml.match(/name="csrf" value="([^"]+)"/)[1];

    const restart = await fetch(`${base}/crm/installations/${installation.id}/service`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: `csrf=${csrf}&action=restart`,
      redirect: 'manual',
    });
    assert.equal(restart.status, 303);
    assert.ok(calls.some((item) => item.command.includes('bot-ctl.sh restart')));

    const save = await fetch(`${base}/crm/installations/${installation.id}/backups`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: `csrf=${encodeURIComponent(csrf)}&action=save-yandex&token=${encodeURIComponent(TOKEN)}`,
      redirect: 'manual',
    });
    assert.equal(save.status, 303);
    const page = await fetch(`${base}/crm/installations/${installation.id}/backups`, { headers: { cookie } });
    const html = await page.text();
    assert.match(html, /Сделать копию/);
    assert.match(html, /Подключить Яндекс\.Диск/);
    assert.doesNotMatch(html, new RegExp(TOKEN));
  } finally {
    server.close();
  }
});
