import assert from 'node:assert/strict';
import test from 'node:test';
import { createNetangelsServer, deleteNetangelsServer } from '../src/hoster/netangels.mjs';
import { buildTelegramEgressScript } from '../src/ssh/telegram-egress.mjs';

const API_KEY = 'na-live-key-value';

function json(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  };
}

test('netangels create waits for Active, opens ssh, and does not echo the key', async () => {
  const calls = [];
  let reads = 0;
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url: String(url), method: opts.method || 'GET', body: opts.body || '' });
    if (String(url).endsWith('/account/token/')) return json({ token: 'bearer-secret' });
    if (String(url).endsWith('/cloud/vms/')) {
      return json({ id: 11, state: 'Building', name: 'msb-1' });
    }
    if (String(url).endsWith('/ssh/create/')) return json({ id: 3 });
    if (String(url).includes('/cloud/vms/11/')) {
      reads += 1;
      return json({ id: 11, state: 'Active', main_ip: '203.0.113.20', name: 'msb-1' });
    }
    return json({ detail: `bad ${API_KEY}` }, 500);
  };
  const server = await createNetangelsServer({
    token: API_KEY,
    name: 'msb-1',
    publicKey: 'ssh-ed25519 AAAA installer',
    fetchImpl,
    sleepImpl: async () => {},
    probePort: async () => true,
    pollMs: 0,
  });
  assert.equal(server.serverId, '11');
  assert.equal(server.ipv4, '203.0.113.20');
  assert.equal(server.status, 'Active');
  const create = calls.find((call) => call.method === 'POST' && call.url.endsWith('/cloud/vms/'));
  const body = JSON.parse(create.body);
  assert.equal(body.tariff, 'start_3');
  assert.equal(body.is_backup_enabled, false);
  assert.equal(body.key_value, 'ssh-ed25519 AAAA installer');
  assert.equal(calls.filter((call) => call.url.endsWith('/ssh/create/')).length, 1);
  assert.ok(reads >= 1);
});

test('netangels error body does not keep the api key', async () => {
  const fetchImpl = async (url) => {
    if (String(url).endsWith('/account/token/')) {
      return json({ detail: `denied ${API_KEY}` }, 403);
    }
    return json({}, 500);
  };
  await assert.rejects(
    () => createNetangelsServer({
      token: API_KEY,
      name: 'msb-1',
      publicKey: 'ssh-ed25519 AAAA',
      fetchImpl,
      sleepImpl: async () => {},
      probePort: async () => true,
    }),
    (err) => {
      assert.equal(String(err.message).includes(API_KEY), false);
      assert.match(err.message, /\[REDACTED\]/);
      return true;
    },
  );
});

test('netangels delete sends DELETE and treats a missing vm as gone', async () => {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url: String(url), method: opts.method || 'GET', body: opts.body || '' });
    if (String(url).endsWith('/account/token/')) return json({ token: 'bearer-secret' });
    if (String(url).endsWith('/cloud/vms/11/')) return json({ id: 11 }, 404);
    return json({ detail: `bad ${API_KEY}` }, 500);
  };
  await deleteNetangelsServer({ token: API_KEY, serverId: 11, fetchImpl });
  const deleted = calls.find((call) => call.method === 'DELETE');
  assert.match(deleted.url, /\/cloud\/vms\/11\/$/);
  assert.match(deleted.body, /"archived":false/);
});

test('telegram egress script reports blocked when no tunnel is configured', () => {
  const script = buildTelegramEgressScript({});
  assert.match(script, /MSB_TG_BLOCKED/);
  assert.match(script, /PRIV=''/);
  assert.match(script, /FORWARD=''/);
});

test('telegram egress script redirects Telegram when a forwarder is set', () => {
  const script = buildTelegramEgressScript({ forward: '203.0.113.5:8443' });
  assert.match(script, /FORWARD='203\.0\.113\.5:8443'/);
  assert.match(script, /DNAT/);
});

test('the memory floor tolerates the kernel reserve of a 4 GB machine', async () => {
  const { memoryFloorMb } = await import('../src/hoster/netangels.mjs');
  assert.equal(memoryFloorMb(4096) <= 4011, true);
  assert.equal(memoryFloorMb(4096) > 2048, true);
  assert.equal(memoryFloorMb(1400), 1330);
});

test('an unread memory size is retried and never upgrades the tariff', async () => {
  const { fitNetangelsMemory } = await import('../src/hoster/netangels.mjs');
  const reads = [0, 0, 4011];
  let changes = 0;
  const fetchImpl = async () => { changes += 1; throw new Error('no tariff change expected'); };
  const mb = await fitNetangelsMemory({ token: 't', serverId: '1', ladder: ['start_4'], minMb: 3891, readMb: async () => reads.shift() ?? 4011, retryMs: 1, fetchImpl });
  assert.equal(mb, 4011);
  assert.equal(changes, 0);
  const none = await fitNetangelsMemory({ token: 't', serverId: '1', ladder: ['start_4'], minMb: 3891, readMb: async () => 0, retries: 2, retryMs: 1, fetchImpl });
  assert.equal(none, 0);
  assert.equal(changes, 0);
});
