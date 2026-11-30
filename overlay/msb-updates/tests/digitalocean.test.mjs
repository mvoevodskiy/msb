import assert from 'node:assert/strict';
import test from 'node:test';
import { createDigitalOceanServer, deleteDigitalOceanServer } from '../src/hoster/digitalocean.mjs';
import { createHetznerServer } from '../src/hoster/hetzner.mjs';

const TOKEN = 'do-test-token';
const KEY = 'ssh-ed25519 AAAA test@msb';

function json(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

test('digitalocean create reserves one droplet and does not echo the token', async () => {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url: String(url), method: opts.method || 'GET', body: opts.body });
    if (String(url).endsWith('/account/keys')) return json({ ssh_key: { id: 4, public_key: KEY } });
    if (String(url).endsWith('/droplets')) {
      return json({
        droplet: {
          id: 15,
          name: 'msb-1',
          status: 'new',
          networks: { v4: [] },
        },
      }, 202);
    }
    return json({
      droplet: {
        id: 15,
        name: 'msb-1',
        status: 'active',
        networks: { v4: [{ ip_address: '203.0.113.20', type: 'public' }] },
      },
    });
  };
  let reserved = null;
  const server = await createDigitalOceanServer({
    token: TOKEN,
    name: 'msb-1',
    publicKey: KEY,
    size: 's-2vcpu-4gb',
    image: 'ubuntu-24-04-x64',
    region: 'fra1',
    fetchImpl,
    sleepImpl: async () => {},
    onServer: async (item) => { reserved = item; },
  });
  assert.equal(server.serverId, 15);
  assert.equal(server.ipv4, '203.0.113.20');
  assert.equal(reserved.serverId, 15);
  assert.equal(calls.filter((call) => call.method === 'POST' && call.url.endsWith('/droplets')).length, 1);
  const body = JSON.parse(calls.find((call) => call.url.endsWith('/droplets') && call.method === 'POST').body);
  assert.equal(body.size, 's-2vcpu-4gb');
  assert.equal(body.region, 'fra1');
  assert.equal(JSON.stringify(calls).includes(TOKEN), false);
  await deleteDigitalOceanServer({
    token: TOKEN,
    serverId: 15,
    fetchImpl: async () => ({ status: 204, ok: true, json: async () => ({}) }),
  });
});

test('a broken hoster body is an unreachable host, not a crash', async () => {
  const fetchImpl = async (url) => {
    if (String(url).endsWith('/ssh_keys')) return json({ ssh_key: { id: 7 } });
    return {
      ok: true,
      status: 200,
      json: async () => { throw new Error(`socket hang up ${TOKEN}`); },
    };
  };
  await assert.rejects(
    () => createHetznerServer({
      token: TOKEN,
      name: 'msb-1',
      publicKey: KEY,
      serverType: 'cpx22',
      image: 'ubuntu-24.04',
      location: 'fsn1',
      fetchImpl,
      sleepImpl: async () => {},
    }),
    (err) => err.code === 'hoster_unreachable' && !String(err.message).includes(TOKEN),
  );
});
