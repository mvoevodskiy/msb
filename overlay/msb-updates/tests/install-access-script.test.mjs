import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { handleInstaller } from '../src/installer/http.mjs';
import { buildAccessScript } from '../src/bot/access-script.mjs';
import { createClientStore } from '../src/store/clients.mjs';
import { createIntentStore } from '../src/store/intents.mjs';
import { createSecretBox } from '../src/store/secrets.mjs';

// Ключ Портала для CRM: GET /v1/install/access-script отдаёт public_key и скрипт под пользователя SSH.
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGbU3Rz4testkey msb-updates-hub';

test('install access-script: service token only, public key and script for the SSH user, bad user 400', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msb-access-'));
  const ctx = {
    config: { portalServiceToken: 'svc-token-for-tests' },
    clients: createClientStore(dir),
    intents: createIntentStore(dir),
    secretBox: createSecretBox(),
    worker: { getPublicKey: () => KEY + '\n', enqueue: async () => {} },
    accessScript: (username) => buildAccessScript({ publicKey: KEY, username }),
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (!(await handleInstaller(req, res, url, ctx))) res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = 'http://127.0.0.1:' + server.address().port + '/v1/install/access-script';
  const auth = { authorization: 'Bearer svc-token-for-tests' };

  assert.equal((await fetch(base)).status, 401);
  assert.equal((await fetch(base, { headers: { authorization: 'Bearer wrong-token-for-tests' } })).status, 401);

  const root = await fetch(base, { headers: auth });
  assert.equal(root.status, 200);
  const rootBody = await root.json();
  assert.equal(rootBody.username, 'root');
  assert.equal(rootBody.public_key, KEY);
  assert.match(rootBody.script, /authorized_keys/);
  assert.doesNotMatch(rootBody.script, /sudoers/);

  const user = await (await fetch(base + '?user=iia-admin', { headers: auth })).json();
  assert.equal(user.username, 'iia-admin');
  assert.equal(user.public_key, KEY);
  assert.match(user.script, /sudoers/);

  const bad = await fetch(base + '?user=' + encodeURIComponent('a b;rm'), { headers: auth });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error, 'bad_user');
});
