import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createInstallerActions } from '../src/installer/actions.mjs';
import { createSecretBox } from '../src/store/secrets.mjs';
import { createClientStore } from '../src/store/clients.mjs';
import { createIntentStore } from '../src/store/intents.mjs';

const token = '123456:AAAAAAAAAAAAAAAAAAAA';

function ctx() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'msb-act-'));
  const queued = [];
  const worker = {
    enqueue: async (id) => { queued.push(id); },
    setBotToken: async () => ({ ok: true }),
    setAdminId: async (id, owner) => ({ ok: true, owner }),
    dropAdminKey: async () => ({ ok: true }),
  };
  const actions = createInstallerActions({
    clients: createClientStore(root),
    intents: createIntentStore(root),
    worker,
    secretBox: createSecretBox(),
    config: { adminIds: [7] },
  });
  return { root, actions, queued };
}

test('reinstall and bot removal wait for one confirmation and do not keep the bot token', async () => {
  const { root, actions, queued } = ctx();
  const clients = createClientStore(root);
  const rec = await clients.createInstallation({
    owner_tg_user_id: 7,
    origin: 'setup',
    host: '10.0.0.8',
    ssh_user: 'root',
    status: 'ready',
    provider_server_id: 'vm1',
  });
  await assert.rejects(() => actions.run({ action: 'system_reinstall', installationId: rec.id }), /confirm_required/);
  const reinstall = await actions.run({ action: 'system_reinstall', installationId: rec.id, confirm: true });
  assert.equal(reinstall.installation.host, '10.0.0.8');
  assert.equal(queued.length, 1);
  const intent = JSON.parse(fs.readFileSync(path.join(root, 'intents', `${reinstall.intentId}.json`), 'utf8'));
  assert.equal(intent.type, 'system_setup');
  assert.equal(JSON.stringify(intent).includes(token), false);
  await assert.rejects(() => actions.run({ action: 'bot_remove', installationId: rec.id }), /confirm_required/);
  const removed = await actions.run({ action: 'bot_remove', installationId: rec.id, confirm: true });
  assert.ok(removed.intentId);
  const deleted = await actions.run({ action: 'server_delete', installationId: rec.id, confirm: true });
  const serverIntent = JSON.parse(fs.readFileSync(path.join(root, 'intents', `${deleted.intentId}.json`), 'utf8'));
  assert.equal(serverIntent.type, 'server_delete');
  assert.equal(serverIntent.provider_server_id, 'vm1');
});

test('a hoster install keeps the platform token out of the installation card', async () => {
  const { actions } = ctx();
  const opened = await actions.run({
    action: 'hoster',
    provider: 'netangels',
    platformToken: 'platform-secret',
    botToken: token,
    name: 'Анна',
  });
  const card = JSON.stringify(opened.installation);
  assert.equal(card.includes('platform-secret'), false);
  assert.equal(card.includes(token), false);
  assert.equal(opened.installation.provider, 'netangels');
});
