import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createInstallerActions } from '../src/installer/actions.mjs';
import { checkHosterServer } from '../src/installer/archive.mjs';
import { createSecretBox } from '../src/store/secrets.mjs';
import { createClientStore } from '../src/store/clients.mjs';
import { createIntentStore } from '../src/store/intents.mjs';

function world({ pools = null, agentAuth = null, check = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'msb-arch-'));
  const clients = createClientStore(root);
  const intents = createIntentStore(root);
  const worker = { enqueue: async () => {}, checkServer: check };
  const actions = createInstallerActions({ clients, intents, worker, secretBox: createSecretBox(), config: { adminIds: [7] }, pools, agentAuth });
  return { root, clients, intents, actions };
}

test('archive is refused while our server lives, pool rows or agent auths are held; reasons come back as codes', async () => {
  const pools = { list: async () => [] };
  const agentAuth = { assignedTo: async () => [{ agent: 'cursor' }] };
  const { clients, actions } = world({ pools, agentAuth });
  const rec = await clients.createInstallation({ owner_tg_user_id: 7, origin: 'site', status: 'ready', provider_server_id: 'vm1', platform_account_id: 'pool-platform' });
  pools.list = async (kind) => (kind === 'bots' ? [{ id: 'b1', status: 'held', installation_id: rec.id }] : []);
  const check = await actions.run({ action: 'archive_check', installationId: rec.id });
  assert.deepEqual(check.blockers.map((b) => b.code).sort(), ['auth_assigned', 'pool_held', 'server_alive']);
  await assert.rejects(() => actions.run({ action: 'archive', installationId: rec.id }), /bad_reason/);
  await assert.rejects(() => actions.run({ action: 'archive', installationId: rec.id, reason: 'ушёл' }), (err) => err.code === 'archive_blocked' && err.blockers.length === 3);
  assert.equal((await clients.getInstallation(rec.id)).archived_at, undefined);
});

test('a deleted installation goes to the archive and back; the card shows the archive fields', async () => {
  const { clients, actions } = world();
  const rec = await clients.createInstallation({ owner_tg_user_id: 7, origin: 'setup', status: 'deleted', provider_server_id: 'vm1' });
  const done = await actions.run({ action: 'archive', installationId: rec.id, reason: 'сервер удалён', actor: 'admin' });
  assert.ok(done.installation.archivedAt);
  assert.equal(done.installation.archivedBy, 'admin');
  assert.equal(done.installation.archiveReason, 'сервер удалён');
  const back = await actions.run({ action: 'unarchive', installationId: rec.id });
  assert.equal(back.installation.archivedAt, null);
  assert.equal((await clients.getInstallation(rec.id)).status, 'deleted');
});

test('a client server may stay with the client only on explicit mark; ours never', async () => {
  const { clients, actions } = world();
  const own = await clients.createInstallation({ owner_tg_user_id: 7, origin: 'site', status: 'ready', provider_server_id: 'vm2', platform_account_id: 'install-secret' });
  await assert.rejects(() => actions.run({ action: 'archive', installationId: own.id, reason: 'возврат' }), (err) => err.blockers?.[0]?.code === 'server_alive_client');
  const ok = await actions.run({ action: 'archive', installationId: own.id, reason: 'возврат', serverWithClient: true });
  assert.ok(ok.installation.archivedAt);
  const ours = await clients.createInstallation({ owner_tg_user_id: 7, origin: 'site', status: 'ready', provider_server_id: 'vm3' });
  await clients.updateInstallation(ours.id, { pool_server_id: 's1' });
  await assert.rejects(() => actions.run({ action: 'archive', installationId: ours.id, reason: 'x', serverWithClient: true }), /archive_blocked/);
});

test('server check: 404 sets server_gone, a live VM only stamps the check, a network failure changes nothing', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'msb-chk-'));
  const clients = createClientStore(root);
  const rec = await clients.createInstallation({ owner_tg_user_id: 7, origin: 'site', status: 'ready', provider: 'netangels', provider_server_id: 'vm9' });
  const account = { token: 'tkn', provider: 'netangels' };
  const live = await checkHosterServer({ rec, account, clients, getters: { netangels: async () => ({ status: 'Active' }) } });
  assert.deepEqual([live.ok, live.exists, live.state], [true, true, 'Active']);
  assert.equal((await clients.getInstallation(rec.id)).status, 'ready');
  const net = await checkHosterServer({ rec, account, clients, getters: { netangels: async () => { throw new Error('fetch failed tkn'); } } });
  assert.deepEqual(net, { ok: false, error: 'hoster_unreachable' });
  const gone = await checkHosterServer({ rec, account, clients, getters: { netangels: async () => { throw Object.assign(new Error('nf'), { status: 404 }); } } });
  assert.equal(gone.exists, false);
  const saved = await clients.getInstallation(rec.id);
  assert.equal(saved.status, 'server_gone');
  assert.equal(saved.server_state, 'missing');
  assert.equal(JSON.stringify(saved).includes('tkn'), false);
  assert.deepEqual(await checkHosterServer({ rec, account: null, clients }), { ok: false, error: 'no_platform_token' });
});

test('server_check action goes through the worker and returns the fresh card', async () => {
  let asked = '';
  const box = {};
  const { clients, actions } = world({ check: async (id) => { asked = id; await box.clients.updateInstallation(id, { status: 'server_gone' }); return { ok: true, exists: false, state: 'missing', checkedAt: 't', status: 'server_gone' }; } });
  box.clients = clients;
  const rec = await clients.createInstallation({ owner_tg_user_id: 7, origin: 'site', status: 'ready', provider_server_id: 'vm1' });
  const out = await actions.run({ action: 'server_check', installationId: rec.id });
  assert.equal(asked, rec.id);
  assert.equal(out.installation.status, 'server_gone');
  assert.equal(out.check.exists, false);
  const bare = await clients.createInstallation({ owner_tg_user_id: 7, origin: 'site', status: 'lead' });
  await assert.rejects(() => actions.run({ action: 'server_check', installationId: bare.id }), /no_server/);
});
