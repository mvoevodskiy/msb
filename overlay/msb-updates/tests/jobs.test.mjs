import { writeJsonAtomic } from '../src/util.mjs';
import { createBus } from '../src/notify/bus.mjs';
import { deliverDue } from '../src/notify/deliver.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Readable, Writable } from 'node:stream';
import { deliveryPaths, EXTENSIONS_PATH, higherOptionLeaked, packDelivery } from '../src/jobs/delivery.mjs';
import { renewalDue, upgradeCharge } from '../src/jobs/decide.mjs';
import { handleJobs } from '../src/jobs/http.mjs';
import { collectDue, noticesPath } from '../src/jobs/clock.mjs';
import { backupRetention, vmSize, withinProjectLimit } from '../src/jobs/limits.mjs';
import { createJobService } from '../src/jobs/service.mjs';
import { createReleaseStore } from '../src/store/releases.mjs';

function dir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'msb-jobs-'));
}

test('machine size, projects and backup copies are read from the config on the next decision', async () => {
  const jobs = createJobService(dir());
  const before = await jobs.readNumbers();
  assert.deepEqual(vmSize(before), { memoryMb: 4096, diskGb: 80, hetznerType: 'cpx22', digitaloceanSize: 's-2vcpu-4gb' });
  assert.equal(withinProjectLimit(5, before.tariffs.start), true);
  assert.equal(withinProjectLimit(6, before.tariffs.start), false);
  assert.equal(withinProjectLimit(99, before.tariffs.max), true);
  assert.deepEqual(backupRetention(before.tariffs.full.backups), { min: 3, max: 3, every_days: 5 });
  assert.deepEqual(backupRetention(before.tariffs.max.backups), { min: 3, max: 5, every_days: 1 });
  await jobs.writeNumbers({ vm: { disk_gb: 40 }, tariffs: { start: { projects_max: 2 } } });
  const after = await jobs.readNumbers();
  assert.equal(after.vm.memory_mb, 4096);
  assert.equal(after.vm.disk_gb, 40);
  assert.equal(after.tariffs.start.price_month, 2500);
  assert.equal(withinProjectLimit(2, after.tariffs.start), true);
  assert.equal(withinProjectLimit(3, after.tariffs.start), false);
});

test('a changed threshold is the next decision without a new process', async () => {
  const jobs = createJobService(dir());
  const end = new Date('2026-12-01T00:00:00Z');
  const now = new Date('2026-11-30T12:00:00Z');
  const before = await jobs.readNumbers();
  assert.equal(renewalDue(end, now, before), true);
  await jobs.writeNumbers({ renew_before_hours: 1 });
  const after = await jobs.readNumbers();
  assert.equal(renewalDue(end, now, after), false);
  assert.equal(upgradeCharge(2500, 6000, 6, after), 3500);
  assert.equal(upgradeCharge(2500, 6000, 5, after), 6000);
});

test('manual tariff activation is the same job as the automatic one', async () => {
  const jobs = createJobService(dir());
  const auto = await jobs.enqueue({
    type: 'tariff_activate',
    installation_id: 'srv_a',
    source: 'auto',
    payload: { tariff_id: 'start', period_end: '2026-12-28T00:00:00Z', version: '1.0.0' },
  });
  const manual = await jobs.enqueue({
    type: 'tariff_activate',
    installation_id: 'srv_b',
    source: 'manual',
    actor: 'operator',
    payload: { tariff_id: 'full', period_end: '2026-12-28T00:00:00Z', version: '1.0.0' },
  });
  assert.equal(auto.type, manual.type);
  assert.equal(auto.card_payment, true);
  assert.equal(manual.card_payment, false);
  assert.equal(manual.actor, 'operator');
  await jobs.complete(manual.id);
  const sub = await jobs.subscription('srv_b');
  assert.equal(sub.tariff_id, 'full');
  assert.equal(sub.token_hash, undefined);
  const issued = await jobs.issueToken('srv_b');
  const during = await jobs.viewByToken(issued.token, new Date('2026-12-01T00:00:00Z'));
  assert.equal(during.updates, true);
  assert.equal(during.limits.file_max_mb, 500);
  assert.equal(during.limits.projects_max, null);
  assert.equal(during.limits.bots_max, null);
  assert.deepEqual(during.limits.backups, { min: 3, max: 3, every_days: 5 });
  await jobs.writeNumbers({ tariffs: { full: { file_max_mb: 80 } } });
  const changed = await jobs.viewByToken(issued.token, new Date('2026-12-01T00:00:00Z'));
  assert.equal(changed.limits.file_max_mb, 80);
  assert.equal(changed.limits.bots_max, null);
  assert.equal(higherOptionLeaked(deliveryPaths({ extensions: false }), EXTENSIONS_PATH), false);
  assert.equal(during.paths.includes(EXTENSIONS_PATH), true);
  const after = await jobs.viewByToken(issued.token, new Date('2027-01-15T00:00:00Z'));
  assert.equal(after.updates, false);
  assert.equal(after.heartbeat, true);
  assert.deepEqual(after.paths, []);
  assert.equal(after.error_support, false);
  const support = await jobs.viewByToken(issued.token, new Date('2027-01-02T00:00:00Z'));
  assert.equal(support.error_support, true);
  assert.equal(support.updates, false);
});

test('a warning is recorded once and a renewal does not turn the tariff on by itself', async () => {
  const root = dir();
  const jobs = createJobService(root);
  const end = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString();
  const queued = await jobs.enqueue({
    type: 'tariff_activate',
    installation_id: 'srv_clock',
    source: 'manual',
    payload: { tariff_id: 'start', period_end: end },
  });
  await jobs.complete(queued.id);
  const first = await collectDue(jobs, root, new Date());
  const second = await collectDue(jobs, root, new Date());
  assert.equal(first.length, 1);
  assert.equal(first[0].kind, 'warn');
  assert.equal(first[0].mark, '5');
  assert.equal(second.length, 0);
  assert.equal((await jobs.subscription('srv_clock')).tariff_id, 'start');
  const ended = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const kzRoot = dir();
  const kzJobs = createJobService(kzRoot);
  await kzJobs.complete((await kzJobs.enqueue({
    type: 'tariff_activate',
    installation_id: 'srv_kz',
    source: 'manual',
    payload: { tariff_id: 'start', period_end: ended },
  })).id);
  const once = await collectDue(kzJobs, kzRoot, new Date());
  const twice = await collectDue(kzJobs, kzRoot, new Date());
  assert.equal(once.filter((item) => item.kind === 'kz').length, 1);
  assert.equal(twice.length, 0);
});

test('a destructive job waits for one confirmation', async () => {
  const jobs = createJobService(dir());
  await assert.rejects(() => jobs.enqueue({ type: 'server_delete', installation_id: 'srv_a' }), /confirm_required/);
  const job = await jobs.enqueue({ type: 'server_delete', installation_id: 'srv_a', confirm: true });
  assert.equal(job.type, 'server_delete');
  const pending = await jobs.listPending();
  assert.equal(pending.length, 1);
});

test('the start delivery does not contain the extension path', async () => {
  const start = deliveryPaths({ extensions: false });
  const full = deliveryPaths({ extensions: true });
  assert.equal(start.includes(EXTENSIONS_PATH), false);
  assert.equal(full.includes(EXTENSIONS_PATH), true);
  const root = dir();
  const source = path.join(root, 'src');
  const ext = path.join(source, '.msb/bot/src/providers/local-ext');
  await fs.promises.mkdir(ext, { recursive: true });
  await fs.promises.writeFile(path.join(source, '.msb/bot/index.js'), 'bot');
  await fs.promises.writeFile(path.join(ext, 'tool.js'), 'ext');
  const packed = path.join(root, 'out');
  await packDelivery(source, packed, { extensions: false });
  assert.equal(fs.existsSync(path.join(packed, '.msb/bot/index.js')), true);
  assert.equal(fs.existsSync(path.join(packed, '.msb/bot/src/providers/local-ext/tool.js')), false);
  await packDelivery(source, packed, { extensions: true });
  assert.equal(fs.existsSync(path.join(packed, '.msb/bot/src/providers/local-ext/tool.js')), true);
});

test('the CRM service token activates a tariff and reads it back', async () => {
  const jobs = createJobService(dir());
  const ctx = { jobs, config: { portalServiceToken: 'portal-test-token' }, meta: null };
  const posted = capture();
  const req = Readable.from([Buffer.from(JSON.stringify({
    type: 'tariff_activate',
    installation_id: 'srv_crm',
    source: 'manual',
    actor: 'Администратор',
    payload: { tariff_id: 'full', period_end: '2026-12-28T00:00:00Z' },
  }))]);
  req.method = 'POST';
  req.headers = { authorization: 'Bearer portal-test-token' };
  await handleJobs(req, posted, new URL('http://portal/v1/jobs'), ctx);
  assert.equal(posted.status, 200);
  const job = JSON.parse(posted.body).job;
  assert.equal(job.status, 'done');
  assert.equal(job.card_payment, false);
  const read = capture();
  const get = Readable.from([]);
  get.method = 'GET';
  get.headers = { authorization: 'Bearer portal-test-token' };
  await handleJobs(get, read, new URL('http://portal/v1/jobs/installations/srv_crm'), ctx);
  assert.equal(JSON.parse(read.body).tariff_id, 'full');
});

test('an active token receives the release without the extension files of a higher tariff', async () => {
  const root = dir();
  const jobs = createJobService(root);
  const end = '2026-12-28T00:00:00Z';
  const now = new Date('2026-12-01T00:00:00Z');
  await jobs.complete((await jobs.enqueue({
    type: 'tariff_activate',
    installation_id: 'srv_start',
    source: 'manual',
    payload: { tariff_id: 'start', period_end: end, version: '1.0.0' },
  })).id);
  await jobs.complete((await jobs.enqueue({
    type: 'tariff_activate',
    installation_id: 'srv_full',
    source: 'manual',
    payload: { tariff_id: 'full', period_end: end, version: '1.0.0' },
  })).id);
  const startToken = (await jobs.issueToken('srv_start')).token;
  const fullToken = (await jobs.issueToken('srv_full')).token;
  const src = path.join(root, 'release');
  await fs.promises.mkdir(path.join(src, 'bot/src/providers/local-ext'), { recursive: true });
  await fs.promises.writeFile(path.join(src, 'bot/index.js'), 'bot');
  await fs.promises.writeFile(path.join(src, 'bot/src/providers/local-ext/tool.js'), 'ext');
  const releases = createReleaseStore(root);
  const published = await releases.publishFromDir({ channel: 'core', version: '1.0.0', fromDir: src });
  const base = published.files.find((file) => file.path === 'bot/index.js');
  const ext = published.files.find((file) => file.path === 'bot/src/providers/local-ext/tool.js');
  const ctx = { jobs, releases, config: {}, meta: null };

  const startList = await ask(ctx, `/v1/service/archive?token=${startToken}`, now);
  assert.equal(startList.status, 200);
  const startFiles = JSON.parse(startList.body).files.map((file) => file.path);
  assert.equal(startFiles.includes('bot/index.js'), true);
  assert.equal(startFiles.includes('bot/src/providers/local-ext/tool.js'), false);

  const startBlob = await ask(ctx, `/v1/service/archive/blobs/${base.sha256}?token=${startToken}`, now);
  assert.equal(startBlob.status, 200);
  assert.equal(startBlob.bytes().toString(), 'bot');
  const hidden = await ask(ctx, `/v1/service/archive/blobs/${ext.sha256}?token=${startToken}`, now);
  assert.equal(hidden.status, 404);
  assert.equal(hidden.body.includes(ext.sha256), false);

  const fullBlob = await ask(ctx, `/v1/service/archive/blobs/${ext.sha256}`, now, fullToken);
  assert.equal(fullBlob.status, 200);
  assert.equal(fullBlob.bytes().toString(), 'ext');

  const later = await ask(ctx, `/v1/service/archive?token=${startToken}`, new Date('2027-01-15T00:00:00Z'));
  assert.equal(later.status, 403);
  assert.equal(later.body.includes(base.sha256), false);
  const laterBlob = await ask(ctx, `/v1/service/archive/blobs/${base.sha256}?token=${startToken}`, new Date('2027-01-15T00:00:00Z'));
  assert.equal(laterBlob.status, 403);
});

function ask(ctx, pathname, now, bearer) {
  const jobs = ctx.jobs;
  const original = jobs.viewByToken.bind(jobs);
  jobs.viewByToken = (token) => original(token, now);
  const req = Readable.from([]);
  req.method = 'GET';
  req.headers = bearer ? { authorization: `Bearer ${bearer}` } : {};
  const res = capture();
  return handleJobs(req, res, new URL(`http://portal${pathname}`), ctx).then(() => {
    jobs.viewByToken = original;
    return res;
  });
}

function capture() {
  const chunks = [];
  const stream = new Writable({
    write(chunk, _enc, done) {
      chunks.push(Buffer.from(chunk));
      done();
    },
  });
  stream.status = 0;
  stream.body = '';
  stream.headers = {};
  stream.writeHead = (status, headers) => {
    stream.status = status;
    stream.headers = headers || {};
  };
  stream.end = (payload) => {
    if (payload != null) stream.body = String(payload);
    Writable.prototype.end.call(stream);
  };
  stream.bytes = () => Buffer.concat(chunks);
  return stream;
}

test('warnings go out once per cutoff in each billing period, including legacy notice records', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'msb-repeated-warn-'));
  let end;
  const called = [];
  const bus = createBus({ dataDir: root, transports: [{ name: 'fixture', send: async event => {
    called.push(event.text);
    return { status: 'sent' };
  } }] });
  const installationId = 'srv_period';
  const jobs = {
    readNumbers: async () => ({ warn_days: [5], renew_before_hours: 24, tariffs: {} }),
    listSubscriptions: async () => [{ installation_id: installationId, period_end: end }],
    subscription: async () => ({ tariff_id: 'full' }),
  };
  const tick = now => deliverDue({ jobs, bus, charges: { get: async () => ({}) }, dataDir: root, now: new Date(now) });
  await writeJsonAtomic(noticesPath(root), [{
    installation_id: installationId, kind: 'warn', mark: '5', at: '2026-11-01T12:00:00Z',
  }]);
  end = '2026-11-06T12:00:00Z';
  await tick('2026-11-01T13:00:00Z');
  assert.equal(called.length, 0);
  for (const [cutoff, due] of [
    ['2026-12-06T12:00:00Z', '2026-12-01T12:00:00Z'],
    ['2027-01-05T12:00:00Z', '2026-12-31T12:00:00Z'],
  ]) {
    end = cutoff;
    await tick(due);
    await tick(due);
  }
  assert.equal(called.length, 2);
});

test('the CRM can request subscription state with notices in a single service RPC', async () => {
  const root = dir();
  const token = 'portal-test-token';
  const sub = { installation_id: 'srv', tariff_id: 'full', period_end: '2027-01-01' };
  let reads = 0;
  const ctx = { config: { dataDir: root, portalServiceToken: token },
    jobs: { listSubscriptions: async () => { reads++; return [sub]; } } };
  const notices = async (query, headers, meta = null) => {
    const response = capture();
    await handleJobs({ method: 'GET', headers }, response, new URL('http://portal/v1/jobs/notices' + query), { ...ctx, meta });
    return JSON.parse(response.body);
  };
  const bearer = { authorization: 'Bearer ' + token };
  assert.deepEqual(await notices('', bearer), { notices: [] });
  assert.deepEqual(await notices('?subscriptions=1', {}, { tg_user_id: 1 }), { notices: [] });
  assert.deepEqual(await notices('?subscriptions=1', bearer), { notices: [], subscriptions: [sub] });
  assert.equal(reads, 1);
});
