import assert from 'node:assert/strict';
import test from 'node:test';
import { createNetangelsServer, isNetworkError } from '../src/hoster/netangels.mjs';

const ok = (body, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
const netErr = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
const base = { token: 'KEY', name: 'msb-abc123', publicKey: 'ssh-ed25519 AAA', sleepImpl: async () => {}, probePort: async () => true };

function fake({ onCreate, onList, onGet }) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const p = url.replace('https://api-ms.netangels.ru', '');
    calls.push((opts.method || 'GET') + ' ' + p);
    if (p === '/api/v1/account/token/') return ok({ token: 'BEARER' });
    if (p === '/api/v1/cloud/vms/' && opts.method === 'POST') return onCreate(calls);
    if (p === '/api/v1/cloud/vms/') return onList(calls);
    if (/ssh\/create/.test(p)) return ok({});
    return onGet ? onGet(calls) : ok({ id: 7, state: 'Active', main_ip: '203.0.113.7', name: 'msb-abc123' });
  };
  return { calls, fetchImpl };
}

test('network errors: classification', () => {
  assert.equal(isNetworkError(netErr()), true);
  assert.equal(isNetworkError(Object.assign(new Error('x'), { name: 'TimeoutError' })), true);
  assert.equal(isNetworkError(Object.assign(new Error('netangels 503'), { status: 503 })), true);
  assert.equal(isNetworkError(Object.assign(new Error('netangels 400 bad'), { status: 400 })), false);
  assert.equal(isNetworkError(null), false);
});

test('status polling survives a dropped connection (the e2e "fetch failed")', async () => {
  let gets = 0;
  const f = fake({
    onCreate: () => ok({ id: 7, state: 'Building', name: 'msb-abc123' }),
    onGet: () => { gets += 1; if (gets <= 2) throw netErr(); return ok({ id: 7, state: 'Active', main_ip: '203.0.113.7', name: 'msb-abc123' }); },
  });
  const server = await createNetangelsServer({ ...base, fetchImpl: f.fetchImpl });
  assert.equal(server.serverId, '7');
  assert.equal(server.status, 'Active');
  assert.equal(f.calls.filter((c) => c === 'POST /api/v1/cloud/vms/').length, 1);
});

test('create: lost response, VM exists by name — no second POST, no duplicate', async () => {
  const f = fake({
    onCreate: () => { throw netErr(); },
    onList: () => ok({ entities: [{ id: 5, name: 'other' }, { id: 7, name: 'msb-abc123', state: 'Active', main_ip: '203.0.113.7' }] }),
  });
  const server = await createNetangelsServer({ ...base, fetchImpl: f.fetchImpl });
  assert.equal(server.serverId, '7');
  assert.equal(f.calls.filter((c) => c === 'POST /api/v1/cloud/vms/').length, 1);
});

test('create: network error and no VM with that name — POST is repeated once', async () => {
  let posts = 0;
  const f = fake({
    onCreate: () => { posts += 1; if (posts === 1) throw netErr(); return ok({ id: 8, state: 'Active', main_ip: '203.0.113.8', name: 'msb-abc123' }); },
    onList: () => ok({ entities: [] }),
  });
  const server = await createNetangelsServer({ ...base, fetchImpl: f.fetchImpl });
  assert.equal(server.serverId, '8');
  assert.equal(posts, 2);
});

test('create: VM list unavailable — no blind re-POST, the error surfaces', async () => {
  const f = fake({ onCreate: () => { throw netErr(); }, onList: () => ok({ detail: 'forbidden' }, 403) });
  await assert.rejects(createNetangelsServer({ ...base, fetchImpl: f.fetchImpl }), /fetch failed/);
  assert.equal(f.calls.filter((c) => c === 'POST /api/v1/cloud/vms/').length, 1);
});

test('create: a real API error (400) is not retried', async () => {
  const f = fake({ onCreate: () => ok({ detail: 'bad tariff' }, 400), onList: () => ok({ entities: [] }) });
  await assert.rejects(createNetangelsServer({ ...base, fetchImpl: f.fetchImpl }), /netangels 400/);
  assert.equal(f.calls.filter((c) => c.startsWith('POST /api/v1/cloud/vms/')).length, 1);
  assert.equal(f.calls.includes('GET /api/v1/cloud/vms/'), false);
});

test('network failure that outlasts retries: error names the call, API host and cause code', async () => {
  const fetchImpl = async () => { throw netErr(); };
  await assert.rejects(
    createNetangelsServer({ ...base, fetchImpl }),
    (err) => /netangels token @ api-ms\.netangels\.ru: fetch failed \(ECONNRESET\)/.test(err.message) && isNetworkError(err),
  );
});

test('token exchange rides out a ~2 min outage (6 failures in a row)', async () => {
  let tokenFails = 0;
  const f = fake({ onCreate: () => ok({ id: 7, state: 'Active', main_ip: '203.0.113.7', name: 'msb-abc123' }) });
  const fetchImpl = async (url, opts) => {
    if (url.endsWith('/api/v1/account/token/') && tokenFails < 6) { tokenFails += 1; throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }); }
    return f.fetchImpl(url, opts);
  };
  const server = await createNetangelsServer({ ...base, fetchImpl });
  assert.equal(server.serverId, '7');
});

test('timeout is reported as timeout with ETIMEDOUT code', async () => {
  const fetchImpl = async () => { throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }); };
  await assert.rejects(createNetangelsServer({ ...base, fetchImpl }), (err) => /@ api-ms\.netangels\.ru: timeout/.test(err.message) && err.code === 'ETIMEDOUT');
});
