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

import { createAgentAuthStore } from '../src/pools/agent-auth.mjs';

const AUTH_SECRET = 'secret-cursor-refresh-xyz';
const authFiles = (agent, val = AUTH_SECRET) => {
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64');
  if (agent === 'cursor') return [{ path: '.config/cursor/auth.json', content_b64: b64({ refreshToken: val }) }];
  if (agent === 'codex') return [{ path: '.codex/auth.json', content_b64: b64({ token: val }) }];
  return [{ path: '.grok/auth.json', content_b64: b64({ token: val }) }];
};

test('agent_auth_apply assigns a pool slot to an existing server without hoster, reuses on repeat, and keeps secrets out', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'msb-act-auth-'));
  const clients = createClientStore(root);
  const intents = createIntentStore(root);
  const agentAuth = createAgentAuthStore(root);
  const slot1 = await agentAuth.add({ agent: 'cursor', label: 'Cursor-1', files: authFiles('cursor', AUTH_SECRET) });
  const slot2 = await agentAuth.add({ agent: 'cursor', label: 'Cursor-2', files: authFiles('cursor', 'other-secret') });
  const codexSlot = await agentAuth.add({ agent: 'codex', label: 'Codex-1', files: authFiles('codex', 'codex-secret') });
  const deliveredCalls = [];
  const worker = {
    enqueue: async () => {},
    deliverAgentAuth: async (instId, slots) => {
      deliveredCalls.push({ instId, ids: slots.map((s) => s.id) });
      for (const s of slots) await agentAuth.markDelivered(s.id, { host: '10.0.0.55' });
      return { ok: true, delivered: slots.map((s) => s.id) };
    },
  };
  const actions = createInstallerActions({
    clients, intents, worker, secretBox: createSecretBox(), config: { adminIds: [7] }, agentAuth,
  });
  const rec = await clients.createInstallation({
    owner_tg_user_id: 7,
    origin: 'setup',
    host: '10.0.0.55',
    ssh_user: 'root',
    status: 'ready',
  });

  // 1. Apply by agent (claims slot1)
  const applied = await actions.run({ action: 'agent_auth_apply', installationId: rec.id, agent: 'cursor' });
  assert.equal(applied.reused, false);
  assert.equal(applied.slot.id, slot1.id);
  assert.ok(applied.slot.delivered_at);
  assert.equal(applied.installation.agentAuths.length, 1);
  assert.equal(applied.installation.agentAuths[0].id, slot1.id);
  assert.equal(applied.installation.recentOperations[0].type, 'agent_auth_apply');
  assert.equal(applied.installation.recentOperations[0].status, 'done');
  assert.equal((await intents.listPending()).length, 0);
  assert.equal(JSON.stringify(applied).includes(AUTH_SECRET), false);

  // 2. Re-apply same agent reuses slot1 without taking slot2
  const again = await actions.run({ action: 'agent_auth_apply', installationId: rec.id, agent: 'cursor' });
  assert.equal(again.reused, true);
  assert.equal(again.slot.id, slot1.id);
  assert.equal(await agentAuth.available('cursor'), 1);

  // 3. Trying to claim another cursor slot for same installation is rejected
  await assert.rejects(
    () => actions.run({ action: 'agent_auth_apply', installationId: rec.id, slotId: slot2.id }),
    /agent_already_assigned/
  );

  // 4. Apply specific slotId for codex
  const codexApplied = await actions.run({ action: 'agent_auth_apply', installationId: rec.id, agent: 'codex', slotId: codexSlot.id });
  assert.equal(codexApplied.reused, false);
  assert.equal(codexApplied.slot.id, codexSlot.id);
  assert.equal(codexApplied.installation.agentAuths.length, 2);

  // 5. Empty pool returns no_auth_slot
  await assert.rejects(
    () => actions.run({ action: 'agent_auth_apply', installationId: rec.id, agent: 'grok' }),
    /no_auth_slot/
  );
  assert.equal(deliveredCalls.length, 3);
});

test('agent_auth_apply rolls back newly claimed slot on SSH delivery failure and blocks archived/hostless installations', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'msb-act-auth-fail-'));
  const clients = createClientStore(root);
  const intents = createIntentStore(root);
  const agentAuth = createAgentAuthStore(root);
  await agentAuth.add({ agent: 'grok', label: 'Grok-1', files: authFiles('grok') });
  const worker = {
    enqueue: async () => {},
    deliverAgentAuth: async () => ({ ok: false, error: 'agent_auth_delivery_failed' }),
  };
  const actions = createInstallerActions({
    clients, intents, worker, secretBox: createSecretBox(), config: { adminIds: [7] }, agentAuth,
  });
  const rec = await clients.createInstallation({
    owner_tg_user_id: 7, origin: 'setup', host: '10.0.0.77', ssh_user: 'root', status: 'ready',
  });
  await assert.rejects(
    () => actions.run({ action: 'agent_auth_apply', installationId: rec.id, agent: 'grok' }),
    /agent_auth_delivery_failed/
  );
  // Slot must be back in pool as available!
  assert.equal(await agentAuth.available('grok'), 1);
  const card = (await actions.run({ action: 'status', installationId: rec.id })).installation;
  assert.equal(card.recentOperations[0].type, 'agent_auth_apply');
  assert.equal(card.recentOperations[0].status, 'failed');

  // Hostless installation -> no_host
  const noHost = await clients.createInstallation({ owner_tg_user_id: 7, origin: 'setup', status: 'creating' });
  await assert.rejects(
    () => actions.run({ action: 'agent_auth_apply', installationId: noHost.id, agent: 'grok' }),
    /no_host/
  );

  // Archived installation -> archived_readonly
  await clients.updateInstallation(rec.id, { archived_at: new Date().toISOString(), archived_by: 'op', archive_reason: 'test' });
  await assert.rejects(
    () => actions.run({ action: 'agent_auth_apply', installationId: rec.id, agent: 'grok' }),
    /archived_readonly/
  );
});

