import assert from 'node:assert/strict';
import test from 'node:test';
import { startNetangelsServer, stopNetangelsServer } from '../src/hoster/netangels.mjs';

const ok = (body, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
const netErr = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });

function fake(onPower) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const p = url.replace('https://api-ms.netangels.ru', '');
    calls.push((opts.method || 'GET') + ' ' + p);
    if (p === '/api/v1/account/token/') return ok({ token: 'BEARER' });
    return onPower(calls, p, opts);
  };
  return { calls, fetchImpl };
}

test('stop posts to /stop/ and returns the VM state', async () => {
  const f = fake(() => ok({ id: 7, state: 'Stopping', name: 'vm' }));
  const vm = await stopNetangelsServer({ token: 'KEY', serverId: '7', fetchImpl: f.fetchImpl });
  assert.deepEqual(f.calls, ['POST /api/v1/account/token/', 'POST /api/v1/cloud/vms/7/stop/']);
  assert.equal(vm.status, 'Stopping');
  assert.equal(vm.serverId, '7');
});

test('start posts to /start/', async () => {
  const f = fake(() => ok({ id: 9, state: 'Starting' }));
  const vm = await startNetangelsServer({ token: 'KEY', serverId: '9', fetchImpl: f.fetchImpl });
  assert.equal(f.calls.at(-1), 'POST /api/v1/cloud/vms/9/start/');
  assert.equal(vm.status, 'Starting');
});

test('stop retries after a network error (idempotent POST)', async () => {
  let n = 0;
  const f = fake(() => { n += 1; if (n === 1) throw netErr(); return ok({ id: 7, state: 'Stopped' }); });
  const vm = await stopNetangelsServer({ token: 'KEY', serverId: '7', fetchImpl: f.fetchImpl, sleepImpl: async () => {} });
  assert.equal(vm.status, 'Stopped');
  assert.equal(f.calls.filter((c) => c.endsWith('/stop/')).length, 2);
});

test('busy VM waits and retries, 404 is passed through', async () => {
  let n = 0;
  const f = fake(() => { n += 1; return n === 1 ? ok({ detail: 'ВМ заблокирована' }, 400) : ok({ id: 7, state: 'Stopped' }); });
  const waits = [];
  const vm = await stopNetangelsServer({ token: 'KEY', serverId: '7', fetchImpl: f.fetchImpl, sleepImpl: async (ms) => { waits.push(ms); } });
  assert.equal(vm.status, 'Stopped');
  assert.deepEqual(waits, [10000]);
  const g = fake(() => ok({ detail: 'not found' }, 404));
  await assert.rejects(startNetangelsServer({ token: 'KEY', serverId: '7', fetchImpl: g.fetchImpl }), (err) => err.status === 404);
});
