import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildExternalIpShell, buildHostBindScript, EXTERNAL_IP_SERVICES } from '../src/bot/access-script.mjs';
import { POOL_PLATFORM_ACCOUNT, resolveHoster } from '../src/hoster/credentials.mjs';
import { createJobService } from '../src/jobs/service.mjs';
import { createGrants } from '../src/jobs/grants.mjs';
import { applyBankStatus } from '../src/payments/apply.mjs';
import {
  acceptAdminClaim, acceptBotToken, acceptHostAddress, botStartLink, noteSystemReady, provisionView,
  resumePaidInstall, startPaidInstall, telegramBotUsername,
} from '../src/payments/provision.mjs';
import { createPaymentLedger } from '../src/payments/ledger.mjs';
import { createPoolStore } from '../src/pools/inventory.mjs';
import { buildBotInstallScript, buildModelEnvScript, modelEnvKey } from '../src/ssh/bot-install.mjs';
import { createClientStore } from '../src/store/clients.mjs';
import { createInstallSecrets, readInstallSecret } from '../src/store/install-secrets.mjs';
import { createIntentStore } from '../src/store/intents.mjs';
import { createSecretBox } from '../src/store/secrets.mjs';
import { readJson } from '../src/util.mjs';

const BOT = '123456:abcdefghijklmnopqrstuvwxyz';
const PLATFORM = 'na-platform-token-secret';

function dir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'msb-auto-'));
}

function world(root, poolOptions) {
  return {
    clients: createClientStore(root),
    jobs: createJobService(root),
    grants: createGrants(root),
    pools: createPoolStore(root, poolOptions),
    secrets: createInstallSecrets(root),
    secretBox: createSecretBox(),
    ledger: createPaymentLedger(root),
    intents: createIntentStore(root),
    telegramGetMe: async () => 'aide_client_bot',
    root,
  };
}

async function pay(box, id, tariff) {
  await box.ledger.add({
    order_id: `ord-${id}`, payment_id: `pay-${id}`, installation_id: id, tariff_id: tariff,
    amount: 100, status: 'pending', defer: true,
  });
  await applyBankStatus({
    jobs: box.jobs, ledger: box.ledger, grants: box.grants, clients: box.clients,
    notice: { OrderId: `ord-${id}`, PaymentId: `pay-${id}`, Status: 'CONFIRMED' },
  });
  return startPaidInstall({ ...box, row: await box.ledger.byOrder(`ord-${id}`) });
}

test('bot_install starts without an owner ID and the site gets a one-time start link after install', async () => {
  const box = world(dir());
  const id = 'site_claim';
  await pay(box, id, 'full');
  await acceptHostAddress({ ...box, installationId: id, host: '203.0.113.60', sshUser: 'root' });
  const saved = await acceptBotToken({ ...box, installationId: id, token: BOT });
  assert.equal(saved.status, 'creating');
  assert.equal(saved.bot_username, 'aide_client_bot');
  const jobs = await box.jobs.listFor(id, 'bot_install');
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].payload.admin_tg_user_id, undefined);
  const claim = (await readInstallSecret(box.root, id)).admin_claim;
  assert.match(claim, /^[A-Za-z0-9_-]{32}$/);
  const rec = await readJson(path.join(box.root, 'installations', `${id}.json`), {});
  assert.equal(JSON.stringify(rec).includes(claim), false);
  // До установки ссылки нет.
  assert.equal((await provisionView(box, id)).start_link, '');
  await box.clients.updateInstallation(id, { bot_installed: true });
  const ready = await resumePaidInstall({ ...box, installationId: id, at: new Date() });
  assert.equal(ready.status, 'ready');
  const shown = await provisionView(box, id);
  assert.equal(shown.start_link, `https://t.me/aide_client_bot?start=${claim}`);
  // Бот сообщил админа: OTT гасится, ссылка без OTT, второй админ не принимается.
  const bound = await acceptAdminClaim({ ...box, installationId: id, adminId: 777 });
  assert.equal(bound.admin_bound, true);
  assert.equal((await readInstallSecret(box.root, id)).admin_claim, null);
  const after = await provisionView(box, id);
  assert.equal(after.start_link, '');
  assert.equal(after.bot_link, 'https://t.me/aide_client_bot');
  await assert.rejects(() => acceptAdminClaim({ ...box, installationId: id, adminId: 778 }), (err) => err.code === 'admin_taken');
  assert.equal((await box.clients.getInstallation(id)).admin_tg_user_id, 777);
  // Повторный system ready не ставит второй bot_install.
  await noteSystemReady({ ...box, installationId: id });
  assert.equal((await box.jobs.listFor(id, 'bot_install')).length, 1);
});

test('the install script carries the claim token instead of ADMIN_ID and refuses neither', () => {
  const claim = 'abcdefghijklmnopqrstuvwxyz012345';
  const script = buildBotInstallScript(null, { claimToken: claim });
  assert.match(script, /MSB_ADMIN_CLAIM=%s\\n' 'abcdefghijklmnopqrstuvwxyz012345'/);
  assert.match(script, /grep -Ev '\^\(ADMIN_ID\|OWNER_USER_ID\|MSB_ADMIN_CLAIM\)='/);
  assert.equal(script.includes('ADMIN_ID=" + admin'), false);
  const owned = buildBotInstallScript(42, {});
  assert.equal(owned.includes('MSB_ADMIN_CLAIM'), false);
  assert.match(owned, /ADMIN_ID=/);
  assert.throws(() => buildBotInstallScript(null, {}), /bad admin id/);
  assert.throws(() => buildBotInstallScript(null, { claimToken: "x';rm -rf /" }), /bad admin id/);
});

test('start links accept only safe usernames and tokens; getMe rejects a dead token', async () => {
  assert.equal(botStartLink('bad name', 'abcdefghijklmnop'), '');
  assert.equal(botStartLink('aide_bot', 'short'), '');
  assert.equal(botStartLink('@aide_bot', ''), 'https://t.me/aide_bot');
  const ok = await telegramBotUsername(BOT, async () => ({ status: 200, json: async () => ({ ok: true, result: { username: 'my_aide_bot' } }) }));
  assert.equal(ok, 'my_aide_bot');
  await assert.rejects(() => telegramBotUsername(BOT, async () => ({ status: 401, json: async () => ({ ok: false, error_code: 401 }) })),
    (err) => err.code === 'bad_token');
  assert.equal(await telegramBotUsername(BOT, async () => { throw new Error('offline'); }), null);
});

test('Maximum delivers the pooled model to the server before the tariff opens', async () => {
  const box = world(dir());
  const id = 'site_model_deliver';
  await box.pools.addServer({ host: '203.0.113.70' });
  await box.pools.addModel({ provider: 'anthropic', label: 'model', secret: 'sk-ant-1' });
  await pay(box, id, 'max');
  await box.clients.updateInstallation(id, { bot_installed: true });
  const calls = [];
  let fail = true;
  const deliverModel = async (installationId) => { calls.push(installationId); return fail ? { ok: false, error: 'model_delivery_failed' } : { ok: true }; };
  const first = await resumePaidInstall({ ...box, deliverModel, installationId: id, at: new Date() });
  assert.equal(first.status, 'no_model');
  assert.equal(first.error, 'model_delivery_failed');
  assert.equal(await box.jobs.subscription(id), null);
  fail = false;
  const second = await resumePaidInstall({ ...box, deliverModel, installationId: id, at: new Date() });
  assert.equal(second.status, 'ready');
  assert.equal(calls.length, 2);
  assert.equal((await box.clients.getInstallation(id)).model_delivered, true);
  await resumePaidInstall({ ...box, deliverModel, installationId: id, at: new Date() });
  assert.equal(calls.length, 2);
  assert.equal(modelEnvKey('anthropic'), 'ANTHROPIC_API_KEY');
  assert.equal(modelEnvKey('x', 'OPENAI_API_KEY'), 'OPENAI_API_KEY');
  assert.equal(modelEnvKey('x', 'BOT_TOKEN'), '');
  assert.equal(modelEnvKey('unknown'), '');
  const script = buildModelEnvScript('ANTHROPIC_API_KEY', 'sk-ant-1');
  assert.match(script, /chmod 600/);
  assert.match(script, /MSB_MODEL_SET/);
  assert.throws(() => buildModelEnvScript('ANTHROPIC_API_KEY', "sk'; rm -rf /"));
});

test('pools report free and held records without secrets, refuse duplicates and remove only free rows', async () => {
  const box = world(dir());
  const a = await box.pools.addServer({ host: '203.0.113.80', label: 'A' });
  await assert.rejects(() => box.pools.addServer({ host: '203.0.113.80' }), (err) => err.code === 'dup_server' && err.status === 409);
  await box.pools.addServer({ host: '203.0.113.81' });
  const bot = await box.pools.addBot({ label: 'b1', secret: BOT, username: 'pool_bot' });
  assert.equal(bot.secret, undefined);
  assert.match(bot.fingerprint, /^[a-f0-9]{12}$/);
  await assert.rejects(() => box.pools.addBot({ label: 'b2', secret: BOT }), (err) => err.code === 'dup_bot');
  await box.pools.addModel({ label: 'm', secret: 'sk-1' });
  await assert.rejects(() => box.pools.addModel({ label: 'm2', secret: 'sk-1' }), (err) => err.code === 'dup_model');
  await box.pools.claimServer('site_x');
  const summary = await box.pools.summary();
  assert.equal(summary.servers.total, 2);
  assert.equal(summary.servers.free, 1);
  assert.equal(summary.servers.held, 1);
  assert.equal(summary.servers.holds[0].installation_id, 'site_x');
  assert.equal(JSON.stringify(summary).includes('sk-1'), false);
  assert.equal(JSON.stringify(summary).includes(BOT), false);
  await assert.rejects(() => box.pools.remove('servers', a.id), (err) => err.code === 'not_free');
  const free = (await box.pools.list('servers')).find((row) => row.status === 'free');
  assert.equal((await box.pools.remove('servers', free.id)).removed, true);
  assert.equal((await box.pools.list('servers')).length, 1);
});

test('a platform token replaces the server pool: Maximum creates a machine and the token stays hidden', async () => {
  const box = world(dir());
  await box.pools.addServer({ host: '203.0.113.90' });
  const shown = await box.pools.setPlatform({ provider: 'netangels', token: PLATFORM });
  assert.deepEqual([shown.enabled, shown.provider, shown.mode, shown.token_set], [true, 'netangels', 'replace', true]);
  assert.equal(JSON.stringify(await box.pools.summary()).includes(PLATFORM), false);
  await assert.rejects(() => box.pools.setPlatform({ provider: 'ovh', token: PLATFORM }), (err) => err.code === 'bad_provider');
  const id = 'site_platform';
  const started = await pay(box, id, 'max');
  assert.equal(started.status, 'creating');
  const rec = await box.clients.getInstallation(id);
  assert.equal(rec.platform_account_id, POOL_PLATFORM_ACCOUNT);
  assert.equal(rec.host, null);
  assert.equal(JSON.stringify(rec).includes(PLATFORM), false);
  assert.equal((await box.jobs.listFor(id, 'system_setup')).length, 1);
  assert.equal((await box.pools.summary()).servers.free, 1);
  const secret = await box.pools.platformSecret();
  assert.deepEqual(resolveHoster({ platformAccountId: POOL_PLATFORM_ACCOUNT, platform: secret }), { token: PLATFORM, provider: 'netangels' });
  // fallback: сначала пул, затем площадка.
  await box.pools.setPlatform({ provider: 'hetzner', token: PLATFORM, mode: 'fallback' });
  await pay(box, 'site_fb1', 'max');
  assert.equal((await box.clients.getInstallation('site_fb1')).host, '203.0.113.90');
  await pay(box, 'site_fb2', 'max');
  assert.equal((await box.clients.getInstallation('site_fb2')).platform_account_id, POOL_PLATFORM_ACCOUNT);
  // Площадка из окружения.
  const envBox = world(dir(), { envPlatform: { provider: 'hetzner', token: PLATFORM, mode: 'replace' } });
  assert.equal((await envBox.pools.platform()).source, 'env');
});

test('an empty server pool is retried once a record is added', async () => {
  const box = world(dir());
  const id = 'site_retry';
  const first = await pay(box, id, 'max');
  assert.equal(first.status, 'no_server');
  await box.pools.addServer({ host: '203.0.113.95' });
  const row = await box.ledger.byOrder(`ord-${id}`);
  const again = await startPaidInstall({ ...box, row });
  assert.equal(again.status, 'creating');
  assert.equal((await box.jobs.listFor(id, 'system_setup')).length, 1);
});

test('a manual installation paid with defer is not taken over by the site branch', async () => {
  const box = world(dir());
  await box.clients.ensureInstallation({ id: 'srv_manual', origin: 'setup', tariff_id: 'max', status: 'ready' });
  await box.ledger.add({ order_id: 'ord-m', payment_id: 'pay-m', installation_id: 'srv_manual', tariff_id: 'max', amount: 1, status: 'confirmed', defer: true });
  const result = await startPaidInstall({ ...box, row: await box.ledger.byOrder('ord-m') });
  assert.equal(result, null);
  assert.equal((await box.clients.getInstallation('srv_manual')).status, 'ready');
});

test('a deferred SSH intent does not block intents that are ready to run', async () => {
  const intents = createIntentStore(dir());
  const stuck = [];
  for (let i = 0; i < 6; i += 1) {
    const rec = await intents.create({ type: 'system_setup', tg_user_id: 1, host: `10.0.0.${i}` });
    await intents.setStatus(rec.id, 'awaiting_ssh', { attempts: 3, next_attempt_at: new Date(Date.now() + 60000).toISOString() });
    stuck.push(rec.id);
  }
  const fresh = await intents.create({ type: 'system_setup', tg_user_id: 1, host: '203.0.113.99' });
  const runnable = await intents.listRunnable(new Date(), 5);
  assert.deepEqual(runnable.map((item) => item.id), [fresh.id]);
  const later = await intents.listRunnable(new Date(Date.now() + 120000), 5);
  assert.equal(later.length, 5);
  assert.equal(later[0].id, stuck[0]);
});

test('the host command reports the external IP first and falls back to hostname -I', () => {
  const shell = buildExternalIpShell();
  for (const svc of EXTERNAL_IP_SERVICES) assert.ok(shell.includes(svc));
  assert.ok(EXTERNAL_IP_SERVICES.length >= 4);
  assert.match(shell, /curl -4 -fsS --max-time 5/);
  assert.ok(shell.indexOf('curl') < shell.indexOf('hostname -I'));
  const command = buildHostBindScript({ publicKey: 'ssh-ed25519 AAAA k', username: 'root', announceUrl: 'https://p.example/v1/payments/host-announce', bindToken: 'abc' });
  assert.ok(command.indexOf('api.ipify.org') < command.indexOf('"host":"$ip"'));
});
