import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { clearExtraDestinations, destinationsForDialog, registerDestination } from '../src/backup/destinations.mjs';
import { uploadGdrive, saveGdrive } from '../src/backup/destinations/gdrive.mjs';
import { uploadYandex, saveYandexToken } from '../src/backup/destinations/yandex.mjs';
import { publicError } from '../src/backup/run.mjs';
import { readConfig } from '../src/backup/store.mjs';
import { handleBackupInput } from '../src/telegram/forms/backup.mjs';
import { handleBackupRoute } from '../src/telegram/routes/backup.mjs';
import { backupCloudScreen, backupDestinationScreen, backupKindScreen, backupListScreen, backupScreen } from '../src/telegram/screens/backup.mjs';
import { extrasScreen } from '../src/telegram/screens/system.mjs';

const TOKEN = 'y0_AgAAAAexampleTokenValue123456';

function callbacks(view) {
  return view.keyboard.inline_keyboard.flat().map(button => button.callback_data);
}

function status(extra = {}) {
  return {
    destination: 'local',
    localRoot: '/home/client/backups',
    yandex: false,
    gdrive: false,
    latest: { projects: null, workspace: null, bot: null },
    ...extra,
  };
}

test('dialog offers three data kinds and two storage methods', () => {
  const home = callbacks(backupScreen(status()));
  assert.deepEqual(home.filter(item => item.startsWith('settings:backup:kind:')), [
    'settings:backup:kind:projects',
    'settings:backup:kind:workspace',
    'settings:backup:kind:bot',
  ]);
  const dest = callbacks(backupDestinationScreen(status()));
  assert.deepEqual(dest, ['settings:backup:dest:local', 'settings:backup:cloud', 'settings:backup']);
  const cloud = backupCloudScreen(status());
  assert.match(cloud.text, /Яндекс\.Диск/);
  assert.match(cloud.text, /Google Drive/);
  assert.equal(cloud.text.includes(TOKEN), false);
  assert.equal(callbacks(cloud).some(item => /r2|token-cloud|внешн/i.test(item)), false);
  assert.ok(callbacks(extrasScreen()).includes('settings:backup'));
  const kind = callbacks(backupKindScreen('workspace', status()));
  assert.ok(kind.includes('settings:backup:list:workspace:0'));
  assert.equal(kind.includes('settings:backup:restore:workspace'), false);
});

test('copy list names the storage and stays inside the button limit', () => {
  const items = Array.from({ length: 9 }, (_, index) => ({
    storage: index === 8 ? 'gdrive' : 'local',
    kind: 'workspace',
    stamp: `2026-11-25T07${String(index).padStart(2, '0')}00Z`,
  }));
  const first = backupListScreen('workspace', { items, page: 0 });
  const data = callbacks(first);
  assert.equal(data.filter(item => item.startsWith('settings:backup:pick:')).length, 8);
  assert.ok(data.includes('settings:backup:list:workspace:1'));
  assert.ok(data.every(item => item.length <= 64));
  assert.equal(first.text.includes('secret'), false);
  const second = backupListScreen('workspace', { items, page: 1 });
  assert.ok(callbacks(second).includes('settings:backup:pick:w:g:2026-11-25T070800Z'));
  assert.match(second.text, /Google Drive/);
});

test('extra storage stays hidden until a dialog flag is set', () => {
  assert.deepEqual(destinationsForDialog().map(item => item.id), ['local', 'yandex', 'gdrive']);
  registerDestination({ id: 'once', title: 'Одноразовый токен', configured: () => false, async store() {} });
  assert.equal(destinationsForDialog().some(item => item.id === 'once'), false);
  registerDestination({ id: 'shown', title: 'Показанное', inDialog: true, configured: () => false, async store() {} });
  assert.equal(destinationsForDialog().some(item => item.id === 'shown'), true);
  clearExtraDestinations();
  assert.deepEqual(destinationsForDialog().map(item => item.id), ['local', 'yandex', 'gdrive']);
});

test('cloud credentials are stored and are not repeated in the chat', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'msb-backup-cloud-'));
  const env = { HOME: home, MSB_BOT_ID: 'default', MSB_RUNTIME_PROFILE: 'msb' };
  const replies = [];
  try {
    await saveYandexToken(TOKEN, {
      env,
      fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    });
    const cfg = await readConfig(env);
    assert.equal(cfg.destination, 'yandex');
    assert.equal(cfg.yandex.token, TOKEN);
    assert.equal((await fs.stat(path.join(home, '.msb', 'backup', 'config.json'))).mode & 0o077, 0);
    await handleBackupInput({
      kind: 'backup-gdrive',
      text: 'client.apps.googleusercontent.com\nsecret-value\nrefresh-value',
      pending: { delete() {} },
      chatId: 1,
      env,
      ctx: { reply: text => replies.push(text) },
      fetch: async () => ({ ok: true, status: 200, json: async () => ({ access_token: 'access' }) }),
    });
    await assert.rejects(
      () => saveGdrive('id\nsecret\nrefresh', {
        env,
        fetch: async () => ({ ok: false, status: 401, json: async () => ({}) }),
      }),
      /не принял доступ/,
    );
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
  assert.equal(replies.join('\n').includes('secret-value'), false);
  assert.equal(publicError(new Error('bad client_secret in body')), 'Не удалось. Доступ к хранилищу отклонён.');
});

test('yandex and google uploads use separate kind folders', async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method || 'GET', auth: options.headers?.Authorization || '' });
    if (String(url).includes('/resources/upload')) return { ok: true, status: 200, json: async () => ({ href: 'https://upload.example/put' }) };
    if (String(url) === 'https://upload.example/put') return { ok: true, status: 201 };
    return { ok: true, status: 201, json: async () => ({}) };
  };
  const file = path.join(os.tmpdir(), `msb-backup-empty-${process.pid}.txt`);
  await fs.writeFile(file, 'archive');
  try {
    const remote = await uploadYandex({ token: TOKEN, kind: 'workspace', stamp: '2026-11-25T070000Z', file, fetch: fetchImpl });
    assert.match(remote, /MSB-backups\/workspace\//);
    assert.equal(calls.some(call => call.url.includes('/projects/')), false);
    assert.equal(calls.some(call => call.auth.includes(TOKEN)), true);
    assert.equal(remote.includes(TOKEN), false);
  } finally { await fs.rm(file, { force: true }); }

  const drive = [];
  const driveFetch = async (url, options = {}) => {
    drive.push(String(url));
    if (String(url).includes('oauth2.googleapis.com')) return { ok: true, status: 200, json: async () => ({ access_token: 'access' }) };
    if (String(url).includes('uploadType=resumable')) return { ok: true, status: 200, headers: { get: () => 'https://upload.example/drive' }, json: async () => ({}) };
    if (String(url).includes('/drive/v3/files?')) return { ok: true, status: 200, json: async () => ({ files: [] }) };
    if (String(url) === 'https://www.googleapis.com/drive/v3/files') return { ok: true, status: 200, json: async () => ({ id: `id-${drive.length}` }) };
    if (String(url) === 'https://upload.example/drive') return { ok: true, status: 200, json: async () => ({}) };
    return { ok: false, status: 500, json: async () => ({}) };
  };
  const creds = { clientId: 'id', clientSecret: 'secret', refreshToken: 'refresh' };
  const gfile = path.join(os.tmpdir(), `msb-backup-gdrive-${process.pid}.txt`);
  await fs.writeFile(gfile, 'archive');
  try {
    const remote = await uploadGdrive({ creds, kind: 'bot', stamp: '2026-11-25T070000Z', file: gfile, fetch: driveFetch });
    assert.match(remote, /MSB-backups\/bot\//);
    assert.equal(drive.some(url => decodeURIComponent(url.replace(/\+/g, ' ')).includes("name = 'bot'")), true);
    assert.equal(remote.includes('secret'), false);
  } finally { await fs.rm(gfile, { force: true }); }
});

test('backup route opens the three-kind screen', async () => {
  const views = [];
  const pending = new Map();
  await handleBackupRoute({
    data: 'settings:backup',
    chatId: 7,
    pending,
    env: { HOME: '/tmp/msb-backup-no-such-home', MSB_BOT_ID: 'default', MSB_RUNTIME_PROFILE: 'msb' },
    show: view => views.push(view),
  });
  assert.equal(pending.has(7), false);
  assert.ok(callbacks(views[0]).includes('settings:backup:kind:workspace'));
  assert.ok(callbacks(views[0]).includes('settings:backup:kind:projects'));
});
