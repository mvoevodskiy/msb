import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { buildBotUpdateScript, buildCoreBundle, buildCoreVersionProbe, parseCoreVersionProbe, safeReleasePath } from '../src/ssh/bot-update.mjs';
import { createInstallerActions } from '../src/installer/actions.mjs';
import { createSecretBox } from '../src/store/secrets.mjs';
import { createClientStore } from '../src/store/clients.mjs';
import { createIntentStore } from '../src/store/intents.mjs';
import { createReleaseStore } from '../src/store/releases.mjs';

test('release paths never touch preserved data', () => {
  for (const bad of ['bots/default/.env', '.env', 'workspace/USER.md', 'updates/state.json', '../x', '/etc/passwd', 'bot/node_modules/x', 'local/a']) {
    assert.throws(() => safeReleasePath(bad), undefined, bad);
  }
  assert.equal(safeReleasePath('bot/index.js'), 'bot/index.js');
});

test('core bundle packs latest manifest files and checks hashes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'msb-bundle-'));
  const src = path.join(root, 'src');
  fs.mkdirSync(path.join(src, 'bot'), { recursive: true });
  fs.writeFileSync(path.join(src, 'bot', 'index.js'), 'console.log(1)\n');
  fs.writeFileSync(path.join(src, 'bot', 'package-lock.json'), '{}\n');
  const releases = createReleaseStore(root);
  await releases.publishFromDir({ channel: 'core', version: '0.3.4-test', fromDir: src });
  const bundle = await buildCoreBundle({ releases, dataDir: root });
  assert.equal(bundle.version, '0.3.4-test');
  const list = execFileSync('tar', ['-tzf', bundle.tarPath]).toString();
  assert.match(list, /bot\/index\.js/);
  assert.match(list, /\.msb-core-paths/);
  await bundle.cleanup();
});

test('version probe reads state.json then puller state; parser validates', () => {
  const probe = buildCoreVersionProbe({ seatUser: 'site01' });
  assert.match(probe, /\/home\/site01|HOME_DIR="\/home\/site01"/);
  assert.match(probe, /applied_core_version/);
  assert.match(probe, /applied_platform_version/);
  assert.deepEqual(parseCoreVersionProbe('MSB_CORE_VERSION=0.3.4-f349ba1\nMSB_CORE_PRESENT=1\n'), { version: '0.3.4-f349ba1', present: true });
  assert.deepEqual(parseCoreVersionProbe('MSB_CORE_VERSION=\nMSB_CORE_PRESENT=0\n'), { version: null, present: false });
});

test('update script backs up, preserves data, restarts all active bots and rolls back', () => {
  const script = buildBotUpdateScript({ seatUser: null, version: '0.3.4-f349ba1' });
  execFileSync('bash', ['-n'], { input: script });
  assert.match(script, /rollback\/bot-before-/);
  assert.match(script, /--exclude \.\/node_modules/);
  assert.match(script, /list-units --type=service --state=active .*msb-bot@\*\.service/);
  assert.match(script, /applied_core_version/);
  assert.match(script, /MSB_ROLLBACK=/);
  assert.match(script, /npm ci --omit=dev/);
  assert.doesNotMatch(script, /rm -rf "\$ROOT\/bots|rm -rf "\$ROOT\/workspace/);
  const seat = buildBotUpdateScript({ seatUser: 'site01', version: '0.3.4-f349ba1' });
  assert.match(seat, /SEAT_UNIT='1'/);
  assert.throws(() => buildBotUpdateScript({ seatUser: null, version: "x'; rm -rf /" }));
});

async function world() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'msb-upd-'));
  const clients = createClientStore(root);
  const intents = createIntentStore(root);
  const queued = [];
  const versions = {};
  const worker = {
    enqueue: async (id) => { queued.push(id); },
    readCoreVersion: async (rec) => {
      const v = versions[rec.id] ?? null;
      await clients.updateInstallation(rec.id, { core_version: v.version ?? v, core_present: v.present ?? true, core_checked_at: new Date().toISOString() });
      return v;
    },
  };
  const releases = { getIndex: async () => ({ latest: '0.3.4-f349ba1' }) };
  const actions = createInstallerActions({ clients, intents, worker, secretBox: createSecretBox(), config: { adminIds: [7] }, releases });
  let n = 0;
  const mk = async (patch) => {
    n += 1;
    const rec = await clients.createInstallation({ owner_tg_user_id: 7, origin: 'setup', host: '10.0.0.' + n, ssh_user: 'root', status: 'ready' });
    return clients.updateInstallation(rec.id, patch);
  };
  return { root, clients, intents, actions, queued, versions, mk };
}

test('bot_update queues a bot_update intent and the card shows core and latest versions', async () => {
  const w = await world();
  const rec = await w.mk({ bot_installed: true });
  w.versions[rec.id] = '0.3.3-9f3c93e';
  const out = await w.actions.run({ action: 'bot_update', installationId: rec.id });
  const intent = JSON.parse(fs.readFileSync(path.join(w.root, 'intents', out.intentId + '.json'), 'utf8'));
  assert.equal(intent.type, 'bot_update');
  assert.equal(w.queued.length, 1);
  const status = await w.actions.run({ action: 'status', installationId: rec.id });
  assert.equal(status.installation.coreVersion, '0.3.3-9f3c93e');
  assert.equal(status.installation.latestCoreVersion, '0.3.4-f349ba1');
  assert.equal(status.installation.updateAvailable, true);
  const nohost = await w.clients.createInstallation({ owner_tg_user_id: 7, origin: 'hoster', status: 'creating' });
  await assert.rejects(() => w.actions.run({ action: 'bot_update', installationId: nohost.id }), /no_host/);
});

test('bot_update_all queues outdated bots and reports up-to-date and skipped ones', async () => {
  const w = await world();
  const old = await w.mk({ bot_installed: true });
  const cur = await w.mk({ bot_installed: true });
  const archived = await w.mk({ bot_installed: true, archived_at: 'now' });
  const nobot = await w.mk({ bot_installed: false });
  const nohost = await w.clients.createInstallation({ owner_tg_user_id: 7, origin: 'hoster', status: 'creating' });
  w.versions[old.id] = '0.3.2-b8377c5';
  w.versions[cur.id] = '0.3.4-f349ba1';
  w.versions[nobot.id] = { version: null, present: false };
  const out = await w.actions.run({ action: 'bot_update_all' });
  assert.equal(out.latestCoreVersion, '0.3.4-f349ba1');
  assert.deepEqual(out.queued.map((q) => q.id), [old.id]);
  assert.deepEqual(out.upToDate, [cur.id]);
  const reasons = Object.fromEntries(out.skipped.map((s) => [s.id, s.reason]));
  assert.equal(reasons[archived.id], 'archived');
  assert.equal(reasons[nobot.id], 'bot_not_installed');
  assert.equal(reasons[nohost.id], 'no_host');
  assert.deepEqual(out.counts, { queued: 1, upToDate: 1, skipped: 3 });
  const again = await w.actions.run({ action: 'bot_update_all' });
  assert.equal(again.counts.queued, 0);
  assert.equal(again.skipped.find((s) => s.id === old.id)?.reason, 'operation_running');
});
