import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createServer } from '../src/api/server.mjs';
import { loadConfig } from '../src/config.mjs';
import { createClientStore } from '../src/store/clients.mjs';

const PASSWORD = 'member-secret-value';

async function login(base, login, password) {
  const logged = await fetch(`${base}/crm/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ login, password }),
    redirect: 'manual',
  });
  return { status: logged.status, cookie: (logged.headers.get('set-cookie') || '').split(';')[0] };
}

test('crm users share a client and an installation, and a password alone does not enter', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msb-crm-users-'));
  const clients = createClientStore(dir);
  await clients.upsertFromTelegram({ id: 11, username: 'anna', first_name: 'Анна' });
  await clients.upsertFromTelegram({ id: 12, username: 'boris', first_name: 'Борис' });
  const shared = await clients.createInstallation({
    owner_tg_user_id: 11,
    owner_name: 'Анна',
    origin: 'setup',
    host: '203.0.113.40',
    status: 'ready',
  });
  const alone = await clients.createInstallation({
    owner_tg_user_id: 12,
    owner_name: 'Борис',
    origin: 'setup',
    host: '203.0.113.41',
    status: 'ready',
  });
  const server = createServer({
    config: loadConfig({
      MSB_UPDATES_DATA: dir,
      PUBLIC_BASE_URL: 'http://127.0.0.1',
      CRM_LOGIN: 'owner',
      CRM_PASSWORD: 'owner-secret-value',
    }),
    clients,
    auth: { resolveBearer: async () => null, hasScope: () => false },
    releases: {},
    intents: {},
    worker: {},
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const passwordOnly = await login(base, '', 'owner-secret-value');
    assert.equal(passwordOnly.status, 401);

    const admin = await login(base, 'owner', 'owner-secret-value');
    assert.equal(admin.status, 303);
    const usersPage = await fetch(`${base}/crm/users`, { headers: { cookie: admin.cookie } });
    const usersHtml = await usersPage.text();
    assert.match(usersHtml, /Пользователи CRM/);
    const csrf = usersHtml.match(/name="csrf" value="([^"]+)"/)[1];
    for (const loginName of ['mira', 'oleg']) {
      const created = await fetch(`${base}/crm/users`, {
        method: 'POST',
        headers: { cookie: admin.cookie, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ csrf, login: loginName, name: loginName, password: PASSWORD, role: 'member' }),
        redirect: 'manual',
      });
      assert.equal(created.status, 303);
    }
    const listed = await fetch(`${base}/crm/users`, { headers: { cookie: admin.cookie } });
    const listedHtml = await listed.text();
    assert.match(listedHtml, /mira/);
    assert.match(listedHtml, /oleg/);
    assert.doesNotMatch(listedHtml, new RegExp(PASSWORD));
    assert.doesNotMatch(listedHtml, /name="user_id"/);

    const clientPage = await fetch(`${base}/crm/clients/11`, { headers: { cookie: admin.cookie } });
    const clientHtml = await clientPage.text();
    const byLogin = new Map();
    for (const match of clientHtml.matchAll(/name="user_id" value="([^"]+)"[^>]*>\s*[^<(]+\(([^)]+)\)/g)) {
      byLogin.set(match[2], match[1]);
    }
    assert.equal(byLogin.size, 3);
    const clientCsrf = clientHtml.match(/name="csrf" value="([^"]+)"/)[1];
    const members = new URLSearchParams();
    members.set('csrf', clientCsrf);
    members.append('user_id', byLogin.get('mira'));
    members.append('user_id', byLogin.get('oleg'));
    const assignedClient = await fetch(`${base}/crm/clients/11/members`, {
      method: 'POST',
      headers: { cookie: admin.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: members,
      redirect: 'manual',
    });
    assert.equal(assignedClient.status, 303);

    const card = await fetch(`${base}/crm/installations/${shared.id}`, { headers: { cookie: admin.cookie } });
    const cardHtml = await card.text();
    const cardCsrf = cardHtml.match(/name="csrf" value="([^"]+)"/)[1];
    const sharedMembers = new URLSearchParams();
    sharedMembers.set('csrf', cardCsrf);
    sharedMembers.append('user_id', byLogin.get('mira'));
    sharedMembers.append('user_id', byLogin.get('oleg'));
    const sharedSave = await fetch(`${base}/crm/installations/${shared.id}/members`, {
      method: 'POST',
      headers: { cookie: admin.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: sharedMembers,
      redirect: 'manual',
    });
    assert.equal(sharedSave.status, 303);
    const aloneCard = await fetch(`${base}/crm/installations/${alone.id}`, { headers: { cookie: admin.cookie } });
    const aloneCsrf = (await aloneCard.text()).match(/name="csrf" value="([^"]+)"/)[1];
    await fetch(`${base}/crm/installations/${alone.id}/members`, {
      method: 'POST',
      headers: { cookie: admin.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf: aloneCsrf, user_id: byLogin.get('mira') }),
      redirect: 'manual',
    });

    const miraSession = await login(base, 'mira', PASSWORD);
    const olegSession = await login(base, 'oleg', PASSWORD);
    const miraList = await (await fetch(`${base}/crm`, { headers: { cookie: miraSession.cookie } })).text();
    const olegList = await (await fetch(`${base}/crm`, { headers: { cookie: olegSession.cookie } })).text();
    assert.match(miraList, /совместная/);
    assert.match(miraList, /203\.0\.113\.40/);
    assert.match(miraList, /203\.0\.113\.41/);
    assert.match(olegList, /203\.0\.113\.40/);
    assert.doesNotMatch(olegList, /203\.0\.113\.41/);
    assert.doesNotMatch(olegList, /Борис/);
    const hidden = await fetch(`${base}/crm/installations/${alone.id}`, { headers: { cookie: olegSession.cookie } });
    assert.equal(hidden.status, 404);
  } finally {
    server.close();
  }
});
