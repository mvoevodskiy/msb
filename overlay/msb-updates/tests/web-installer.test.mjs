import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createServer } from '../src/api/server.mjs';
import { loadConfig } from '../src/config.mjs';
import { createClientStore } from '../src/store/clients.mjs';
import { createIntentStore } from '../src/store/intents.mjs';
import { createSecretBox } from '../src/store/secrets.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGbU3Rz4testkey msb-updates-hub';
const PLATFORM = 'hcloud_test_token_value_123456';
const BOT = '123456789:AAHbotTokenValueForTestsOnly00';

test('web page has the current installer actions', () => {
  const html = fs.readFileSync(path.join(root, 'web/public/index.html'), 'utf8');
  const script = fs.readFileSync(path.join(root, 'web/public/app.js'), 'utf8');
  assert.match(html, /Создать сервер/);
  assert.match(html, /Настроить систему/);
  assert.match(html, /Миграция IIA → MSB/);
  assert.match(html, /href="\/offer"/);
  assert.match(html, /href="\/privacy"/);
  for (const name of ['offer.html', 'privacy.html']) {
    const doc = fs.readFileSync(path.join(root, 'web/public', name), 'utf8');
    assert.match(doc, /Это предварительная версия и юридической силы не имеет/);
    assert.doesNotMatch(doc, /Техническая заглушка/);
  }
  assert.doesNotMatch(html, /Подключить обвязку|Новый сервер/);
  assert.match(script, /\/v1\/install\/hoster/);
  assert.match(script, /\/v1\/install\/setup/);
});

test('web setup and hoster create a record without keeping the bot token', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msb-web-'));
  const clients = createClientStore(dir);
  const intents = createIntentStore(dir);
  const secretBox = createSecretBox();
  const enqueued = [];
  const config = loadConfig({ PUBLIC_BASE_URL: 'http://127.0.0.1:8787' });
  const server = createServer({
    config,
    clients,
    intents,
    secretBox,
    auth: {
      resolveBearer: async (token) => (token === 'session'
        ? { tg_user_id: 42, kind: 'web_session', scopes: ['web:open'] }
        : null),
      hasScope: (meta, scope) => meta.scopes.includes(scope),
    },
    releases: {},
    worker: {
      getPublicKey: () => KEY,
      enqueue: async (id) => { enqueued.push(id); },
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { authorization: 'Bearer session', 'content-type': 'application/json' };
  try {
    const page = await fetch(base);
    assert.match(await page.text(), /id="btn-setup"/);
    for (const [route, title] of [['/offer', 'Публичная оферта'], ['/privacy', 'Политика конфиденциальности']]) {
      const doc = await fetch(base + route);
      const body = await doc.text();
      assert.equal(doc.status, 200);
      assert.match(doc.headers.get('content-type') || '', /text\/html/);
      assert.match(body, /Это предварительная версия и юридической силы не имеет/);
      assert.match(body, new RegExp(title));
    }

    const script = await fetch(`${base}/v1/installer/access-script?user=root`, { headers });
    const scriptBody = await script.json();
    assert.equal(script.status, 200);
    assert.match(scriptBody.script, /authorized_keys/);
    assert.doesNotMatch(scriptBody.script, /sudoers/);

    const missing = await fetch(`${base}/v1/install/setup`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ host: '203.0.113.10', ssh_user: 'root' }),
    });
    assert.equal(missing.status, 400);

    const setup = await fetch(`${base}/v1/install/setup`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        host: '203.0.113.10',
        ssh_user: 'root',
        owner_tg_user_id: 1857089,
        bot_token: BOT,
      }),
    });
    const setupBody = await setup.json();
    assert.equal(setup.status, 200);
    assert.equal(setupBody.intent.migrate_from, null);
    assert.equal(setupBody.intent.host, '203.0.113.10');
    assert.equal(enqueued.includes(setupBody.intent.id), true);
    assert.equal(secretBox.peek(setupBody.installation.id), BOT);
    const setupFile = fs.readFileSync(path.join(dir, 'installations', `${setupBody.installation.id}.json`), 'utf8');
    assert.match(setupFile, /1857089/);
    assert.doesNotMatch(setupFile, new RegExp(BOT));
    assert.doesNotMatch(JSON.stringify(setupBody), new RegExp(BOT));

    const retired = await fetch(`${base}/v1/install/intents`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ type: 'ext_overlay', host: '203.0.113.10' }),
    });
    assert.equal(retired.status, 410);

    const created = await fetch(`${base}/v1/install/hoster`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ platform_token: PLATFORM, bot_token: BOT }),
    });
    const createdBody = await created.json();
    assert.equal(created.status, 200);
    assert.equal(secretBox.peek(createdBody.installation.id), BOT);
    const stored = fs.readFileSync(path.join(dir, 'installations', `${createdBody.installation.id}.json`), 'utf8');
    const clientFile = fs.readFileSync(path.join(dir, 'clients', '42.json'), 'utf8');
    assert.doesNotMatch(stored, new RegExp(BOT));
    assert.doesNotMatch(JSON.stringify(createdBody), new RegExp(BOT));
    assert.doesNotMatch(JSON.stringify(createdBody), new RegExp(PLATFORM));
    assert.match(clientFile, new RegExp(PLATFORM));
  } finally {
    server.close();
  }
});
