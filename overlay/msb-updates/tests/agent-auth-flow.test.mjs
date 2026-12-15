import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAgentAuthStore } from '../src/pools/agent-auth.mjs';
import { createPoolStore } from '../src/pools/inventory.mjs';
import { handlePools } from '../src/pools/http.mjs';
import { createClientStore } from '../src/store/clients.mjs';
import { createJobService } from '../src/jobs/service.mjs';
import { createGrants } from '../src/jobs/grants.mjs';
import { createInstallSecrets } from '../src/store/install-secrets.mjs';
import { createPaymentLedger } from '../src/payments/ledger.mjs';
import { releaseRefunded, resumePaidInstall } from '../src/payments/provision.mjs';
import { createOwnerAlert } from '../src/notify/owner.mjs';

const SECRET = 'cursor-refresh-SECRET-flow';
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64');
const files = () => [{ path: '.config/cursor/auth.json', content_b64: b64({ refreshToken: SECRET }) }];

function world() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'msb-auth-flow-'));
  const alerts = [];
  const delivered = [];
  const box = {
    root, clients: createClientStore(root), jobs: createJobService(root), grants: createGrants(root),
    pools: createPoolStore(root), secrets: createInstallSecrets(root), ledger: createPaymentLedger(root),
    agentAuth: createAgentAuthStore(root), config: { agentAuthAgents: ['cursor'] },
    alertOwner: async (key, text) => { alerts.push({ key, text }); return { status: 'sent' }; },
    deliverModel: async () => ({ ok: true }),
  };
  box.deliverAgentAuth = async (installationId, slots) => {
    for (const slot of slots) { delivered.push([installationId, slot.id]); await box.agentAuth.markDelivered(slot.id, {}); }
    return { ok: true };
  };
  return { box, alerts, delivered };
}

async function maxReady(box, id) {
  await box.clients.ensureInstallation({ id, origin: 'site', tariff_id: 'max', status: 'creating' });
  await box.clients.updateInstallation(id, { bot_installed: true, host: '203.0.113.' + (10 + id.length) });
  await box.pools.addModel({ provider: 'fixture', label: 'model ' + id, secret: 'sk-' + id });
}

test('Maximum waits in no_auth with an empty store, tells the owner, and opens after a login is added', async () => {
  const { box, alerts, delivered } = world();
  await maxReady(box, 'site_m1');
  const waiting = await resumePaidInstall({ ...box, installationId: 'site_m1', at: new Date() });
  assert.equal(waiting.status, 'no_auth');
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].text, /agent-auth\.mjs login --agent cursor/);
  const added = await box.agentAuth.add({ agent: 'cursor', label: 'acc1', files: files() });
  const opened = await resumePaidInstall({ ...box, installationId: 'site_m1', at: new Date() });
  assert.equal(opened.status, 'ready');
  assert.deepEqual(delivered, [['site_m1', added.id]]);
  assert.ok(alerts.some((item) => item.key === 'auth-last:cursor'));
  const meta = (await box.agentAuth.list())[0];
  assert.equal(meta.status, 'assigned');
  assert.equal(meta.installation_id, 'site_m1');
  // Повтор не доставляет второй раз и не берёт второй каталог.
  await resumePaidInstall({ ...box, installationId: 'site_m1', at: new Date() });
  assert.equal(delivered.length, 1);
});

test('without AGENT_AUTH_AGENTS the flow is unchanged', async () => {
  const { box } = world();
  box.config = { agentAuthAgents: [] };
  await maxReady(box, 'site_off');
  assert.equal((await resumePaidInstall({ ...box, installationId: 'site_off', at: new Date() })).status, 'ready');
});

test('a refund pulls the agent auth back before the pool server is released', async () => {
  const { box } = world();
  const order = [];
  box.pools.pullAgentAuth = async (id, options) => { order.push(['pull', id, options.force]); return { ok: true }; };
  const release = box.pools.release.bind(box.pools);
  box.pools.release = async (kind, id) => { order.push(['release', kind]); return release(kind, id); };
  await box.clients.ensureInstallation({ id: 'site_r', origin: 'site', tariff_id: 'max', status: 'ready' });
  await releaseRefunded({ clients: box.clients, pools: box.pools }, 'site_r');
  assert.deepEqual(order[0], ['pull', 'site_r', true]);
  assert.equal(order[1][0], 'release');
});

test('owner alert stays silent without a chat and does not repeat the same key', async () => {
  const sent = [];
  const fetchImpl = async (url, init) => { sent.push(JSON.parse(init.body)); return { ok: true }; };
  assert.equal((await createOwnerAlert({ token: 't', fetchImpl })('k', 'x')).status, 'skipped');
  const alert = createOwnerAlert({ token: 't', chatId: '-100', threadId: '503', fetchImpl });
  assert.equal((await alert('k', 'hello')).status, 'sent');
  assert.equal((await alert('k', 'hello')).status, 'duplicate');
  assert.deepEqual(sent, [{ chat_id: '-100', text: 'hello', message_thread_id: 503 }]);
});

test('pools API: add a login, see the store without tokens, reserve a server, tag an order', async () => {
  const { box } = world();
  const ctx = { ...box, config: { portalServiceToken: 'svc-token', agentAuthAgents: [] } };
  const server = http.createServer(async (req, res) => {
    if (!(await handlePools(req, res, new URL(req.url, 'http://x'), ctx))) { res.statusCode = 404; res.end(); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (method, url, body, token = 'svc-token') => {
    const r = await fetch(base + url, { method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, text: await r.text() };
  };
  try {
    assert.equal((await call('GET', '/v1/pools/auths', null, 'wrong')).status, 401);
    const added = await call('POST', '/v1/pools/auths', { agent: 'cursor', label: 'acc1', files: files() });
    assert.equal(added.status, 201);
    assert.equal(added.text.includes(SECRET), false);
    const listed = await call('GET', '/v1/pools/auths');
    assert.equal(listed.text.includes(SECRET), false);
    assert.equal(JSON.parse(listed.text).summary.cursor.available, 1);
    const summary = JSON.parse((await call('GET', '/v1/pools')).text);
    assert.equal(summary.auths.cursor.total, 1);
    assert.equal((await call('POST', '/v1/pools/auths', { agent: 'cursor', files: [{ path: '.bashrc', content_b64: b64({}) }] })).status, 400);
    const row = JSON.parse((await call('POST', '/v1/pools/servers', { host: '203.0.113.99' })).text);
    const reserved = JSON.parse((await call('POST', '/v1/pools/servers/reserve', { id: row.id, reserved_for: 'VIP' })).text);
    assert.equal(reserved.reserved_for, 'tag:vip');
    await box.clients.ensureInstallation({ id: 'site_t', origin: 'site', tariff_id: 'max', status: 'paid' });
    const tagged = JSON.parse((await call('POST', '/v1/pools/tag', { installation_id: 'site_t', tag: 'VIP' })).text);
    assert.equal(tagged.reserve_tag, 'vip');
    const id = JSON.parse(added.text).id;
    assert.equal(JSON.parse((await call('POST', '/v1/pools/auths/remove', { id })).text).removed, true);
  } finally {
    server.close();
  }
});
