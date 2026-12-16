import assert from 'node:assert/strict';
import test from 'node:test';
import { crmInstallationUrl, manualPower, runExpiry } from '../src/jobs/expiry.mjs';

const H = 3600 * 1000;
const T0 = Date.parse('2026-12-10T00:00:00Z');

function world(recs, subs) {
  const store = new Map(recs.map((r) => [r.id, { ...r }]));
  const clients = {
    async getInstallation(id) { const r = store.get(id); return r ? { ...r } : null; },
    async updateInstallation(id, patch) { const r = { ...store.get(id), ...patch }; store.set(id, r); return { ...r }; },
  };
  const jobs = {
    async listSubscriptions() { return subs; },
    async subscription(id) { return subs.find((s) => s.installation_id === id) || null; },
  };
  const calls = [];
  const vm = { state: 'Active', fail: null };
  const power = {
    async state() { calls.push('get'); if (vm.fail) throw vm.fail; return vm.state; },
    async stop() { calls.push('stop'); if (vm.fail) throw vm.fail; vm.state = 'Stopped'; },
    async start() { calls.push('start'); if (vm.fail) throw vm.fail; vm.state = 'Active'; },
  };
  const alerts = [];
  const alertOwner = async (key, text) => { alerts.push({ key, text }); };
  return { store, clients, jobs, calls, vm, alerts, alertOwner, power };
}

const ours = (id, extra = {}) => ({ id, status: 'ready', provider: 'netangels', provider_server_id: '11', platform_account_id: 'pool-platform', ...extra });

test('expiry sets expired and alerts owner with CRM deep link; client server is never powered off', async () => {
  const w = world([
    ours('a'),
    { id: 'c', status: 'ready', provider: 'netangels', provider_server_id: '12', platform_account_id: 'install-secret' },
  ], [
    { installation_id: 'a', tariff_id: 'max', period_end: new Date(T0).toISOString() },
    { installation_id: 'c', tariff_id: 'full', period_end: new Date(T0).toISOString() },
  ]);
  const now = new Date(T0 + 1 * H);
  await runExpiry({ ...w, now });
  assert.equal(w.store.get('a').status, 'expired');
  assert.equal(w.store.get('c').status, 'expired');
  assert.equal(w.alerts.length, 2);
  assert.ok(w.alerts[0].text.includes('https://crm.aide.win/?page=portal&installation=a'));
  assert.deepEqual(w.calls, []);
  await runExpiry({ ...w, now: new Date(T0 + 49 * H) });
  assert.deepEqual(w.calls.filter((c) => c === 'stop'), ['stop']);
  assert.equal(w.store.get('a').status, 'server_off');
  assert.equal(w.store.get('a').server_off_by, 'expiry');
  assert.equal(w.store.get('c').status, 'expired');
  assert.equal(w.alerts.length, 3);
  assert.ok(w.alerts[2].text.includes('installation=a'));
});

test('before 48h our server stays on; archived installations are skipped', async () => {
  const w = world([ours('a'), ours('z', { archived_at: 'x' })], [
    { installation_id: 'a', tariff_id: 'max', period_end: new Date(T0).toISOString() },
    { installation_id: 'z', tariff_id: 'max', period_end: new Date(T0).toISOString() },
  ]);
  await runExpiry({ ...w, now: new Date(T0 + 47 * H) });
  assert.equal(w.store.get('a').status, 'expired');
  assert.deepEqual(w.calls, []);
  assert.equal(w.store.get('z').status, 'ready');
  assert.equal(w.alerts.length, 1);
});

test('already stopped VM is not stopped again; hoster failure keeps state; 404 → server_gone', async () => {
  const subs = [{ installation_id: 'a', tariff_id: 'max', period_end: new Date(T0).toISOString() }];
  const w = world([ours('a')], subs);
  w.vm.state = 'Stopped';
  await runExpiry({ ...w, now: new Date(T0 + 49 * H) });
  assert.deepEqual(w.calls, ['get']);
  assert.equal(w.store.get('a').status, 'server_off');

  const f = world([ours('a')], subs);
  f.vm.fail = new Error('fetch failed');
  await runExpiry({ ...f, now: new Date(T0 + 49 * H) });
  assert.equal(f.store.get('a').status, 'expired');

  const g = world([ours('a')], subs);
  g.vm.fail = Object.assign(new Error('404'), { status: 404 });
  await runExpiry({ ...g, now: new Date(T0 + 49 * H) });
  assert.equal(g.store.get('a').status, 'server_gone');
});

test('payment after shutdown starts our server; manual shutdown is not auto-started', async () => {
  const subs = [{ installation_id: 'a', tariff_id: 'max', period_end: new Date(T0 + 100 * H).toISOString() }];
  const w = world([ours('a', { status: 'server_off', server_off_by: 'expiry', status_before_expiry: 'ready' })], subs);
  w.vm.state = 'Stopped';
  await runExpiry({ ...w, now: new Date(T0 + 50 * H) });
  assert.ok(w.calls.includes('start'));
  assert.equal(w.store.get('a').status, 'ready');

  const mm = world([ours('a', { status: 'server_off', server_off_by: 'manual' })], subs);
  mm.vm.state = 'Stopped';
  await runExpiry({ ...mm, now: new Date(T0 + 50 * H) });
  assert.deepEqual(mm.calls, []);
  assert.equal(mm.store.get('a').status, 'server_off');

  const e = world([ours('a', { status: 'expired', status_before_expiry: 'ready' })], subs);
  await runExpiry({ ...e, now: new Date(T0 + 50 * H) });
  assert.equal(e.store.get('a').status, 'ready');
});

test('manual stop/start: only our server, confirm-independent logic, status server_off', async () => {
  const w = world([ours('a'), { id: 'c', status: 'ready', provider_server_id: '5', platform_account_id: 'install-secret' }], []);
  const off = await manualPower({ action: 'server_stop', installationId: 'a', ...w });
  assert.equal(off.installation.status, 'server_off');
  assert.equal(w.store.get('a').server_off_by, 'manual');
  const on = await manualPower({ action: 'server_start', installationId: 'a', ...w });
  assert.equal(on.installation.status, 'ready');
  await assert.rejects(manualPower({ action: 'server_stop', installationId: 'c', ...w }), (err) => err.code === 'not_our_server');
  assert.equal(crmInstallationUrl('x y', 'https://crm.example/'), 'https://crm.example/?page=portal&installation=x%20y');
});
