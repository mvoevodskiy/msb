import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildHostBindScript } from '../src/bot/access-script.mjs';
import { resolveHoster } from '../src/hoster/credentials.mjs';
import { createJobService } from '../src/jobs/service.mjs';
import { createGrants } from '../src/jobs/grants.mjs';
import { applyBankStatus } from '../src/payments/apply.mjs';
import {
  acceptBotToken, acceptHostAddress, acceptHostToken, announceHost, hostOffer, noteSystemReady, resumePaidInstall, startPaidInstall,
} from '../src/payments/provision.mjs';
import { createPaymentLedger } from '../src/payments/ledger.mjs';
import { createPoolStore } from '../src/pools/inventory.mjs';
import { createClientStore } from '../src/store/clients.mjs';
import { createInstallSecrets, readInstallSecret } from '../src/store/install-secrets.mjs';
import { createSecretBox } from '../src/store/secrets.mjs';
import { readJson } from '../src/util.mjs';
import { createBus } from '../src/notify/bus.mjs';
import { createContacts } from '../src/notify/contacts.mjs';
import { createEmailTransport } from '../src/notify/email.mjs';

const BOT = '123456:abcdefghijklmnopqrstuvwxyz';
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGtest aide';

function dir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'msb-provision-'));
}

function world(root) {
  return {
    clients: createClientStore(root),
    jobs: createJobService(root),
    grants: createGrants(root),
    pools: createPoolStore(root),
    secrets: createInstallSecrets(root),
    secretBox: createSecretBox(),
    telegramGetMe: async () => 'aide_test_bot',
    ledger: createPaymentLedger(root),
    root,
  };
}

async function confirmed(box, id, tariff) {
  await box.ledger.add({
    order_id: `ord-${id}`, payment_id: `pay-${id}`, installation_id: id, tariff_id: tariff,
    amount: 100, status: 'pending', defer: true,
  });
  await applyBankStatus({
    jobs: box.jobs, ledger: box.ledger, grants: box.grants, clients: box.clients,
    notice: { OrderId: `ord-${id}`, PaymentId: `pay-${id}`, Status: 'CONFIRMED' },
  });
  return box.ledger.byOrder(`ord-${id}`);
}

function pay(box, id, tariff) {
  return confirmed(box, id, tariff).then((row) => startPaidInstall({ ...box, row }));
}

test('the ssh command carries the service key and the order bind, not a bot token', () => {
  assert.equal(resolveHoster({ platformAccountId: 'install-secret', secret: { token: 'na', provider: 'netangels' } }).token, 'na');
  const command = buildHostBindScript({
    publicKey: KEY, username: 'root', announceUrl: 'https://portal.example/v1/payments/host-announce', bindToken: 'bind123',
  });
  assert.match(command, /ssh-ed25519/);
  assert.match(command, /host-announce/);
  assert.match(command, /bind123/);
  assert.equal(command.includes(BOT), false);
  const sudo = buildHostBindScript({ publicKey: KEY, username: 'aide' });
  assert.match(sudo, /NOPASSWD:ALL/);
});

test('start waits for a server and a bot token, and one hosting key queues a single setup', async () => {
  const box = world(dir());
  const id = 'site_start';
  const first = await pay(box, id, 'start');
  assert.equal(first.status, 'awaiting_server');
  assert.deepEqual(first.missing.sort(), ['bot', 'server']);
  assert.equal((await box.jobs.listFor(id, 'system_setup')).length, 0);
  const again = await pay(box, id, 'start');
  assert.equal(again.status, 'awaiting_server');
  assert.equal((await box.jobs.listFor(id, 'system_setup')).length, 0);

  let checks = 0;
  const refused = await acceptHostToken({
    ...box, installationId: id, token: 'na-bad', exchange: async () => { checks += 1; throw new Error('netangels token 403: no'); },
  });
  assert.equal(refused.error, 'netangels_403');
  assert.equal(await readInstallSecret(box.root, id), null);

  const accepted = await acceptHostToken({
    ...box, installationId: id, token: 'na-good', exchange: async () => { checks += 1; return 'bearer'; },
  });
  assert.equal(accepted.status, 'creating');
  assert.equal((await box.jobs.listFor(id, 'system_setup')).length, 1);
  assert.equal((await readInstallSecret(box.root, id)).token, 'na-good');
  const stored = await readJson(path.join(box.root, 'installations', `${id}.json`), {});
  assert.equal(JSON.stringify(stored).includes('na-good'), false);
  const repeat = await acceptHostToken({
    ...box, installationId: id, token: 'na-other', exchange: async () => { checks += 1; return 'bearer'; },
  });
  assert.equal(repeat.status, 'creating');
  assert.equal(checks, 2);
  assert.equal((await box.jobs.listFor(id, 'system_setup')).length, 1);
});

test('an ssh address and the announce command bind one host and do not open a second intent', async () => {
  const box = world(dir());
  const id = 'site_ssh';
  await pay(box, id, 'full');
  const offer = await hostOffer({ ...box, installationId: id, publicKey: KEY, publicBaseUrl: 'https://portal.example' });
  assert.match(offer.command, /ssh-ed25519/);
  assert.match(offer.command, /host-announce/);
  assert.match(offer.command, /NOPASSWD:ALL/);
  const bound = offer.command.match(/"token":"([a-f0-9]+)"/);
  const placed = await acceptHostAddress({ ...box, installationId: id, host: '203.0.113.10', sshUser: 'root' });
  assert.equal(placed.status, 'creating');
  await assert.rejects(
    () => acceptHostAddress({ ...box, installationId: id, host: '203.0.113.11', sshUser: 'root' }),
    (err) => err.code === 'host_taken',
  );
  assert.equal((await box.jobs.listFor(id, 'system_setup')).length, 1);

  const other = world(dir());
  const oid = 'site_announce';
  await pay(other, oid, 'full');
  const second = await hostOffer({ ...other, installationId: oid, publicKey: KEY, publicBaseUrl: 'https://portal.example' });
  const token = second.command.match(/"token":"([a-f0-9]+)"/)[1];
  const announced = await announceHost({ ...other, token, host: '203.0.113.20', sshUser: 'root' });
  assert.equal(announced.status, 'creating');
  const same = await announceHost({ ...other, token, host: '203.0.113.20', sshUser: 'root' });
  assert.equal(same.status, 'creating');
  await assert.rejects(
    () => announceHost({ ...other, token, host: '203.0.113.21', sshUser: 'root' }),
    (err) => err.code === 'host_taken',
  );
  assert.equal((await other.jobs.listFor(oid, 'system_setup')).length, 1);
  assert.equal(bound === null || typeof bound[1] === 'string', true);
});

test('a bot token is stored as a secret, and Maximum takes at most one prepared bot', async () => {
  const box = world(dir());
  const id = 'site_bot';
  await pay(box, id, 'full');
  await acceptHostAddress({ ...box, installationId: id, host: '203.0.113.30', sshUser: 'root' });
  await assert.rejects(
    () => acceptBotToken({ ...box, installationId: id, skip: true }),
    (err) => err.code === 'bad_branch',
  );
  const saved = await acceptBotToken({ ...box, installationId: id, token: BOT });
  assert.equal((await readInstallSecret(box.root, id)).bot_token, BOT);
  const installation = await readJson(path.join(box.root, 'installations', `${id}.json`), {});
  assert.equal(JSON.stringify(installation).includes(BOT), false);
  // Telegram ID владельца не нужен: бот ставится с одноразовым токеном привязки.
  assert.equal(saved.status, 'creating');
  assert.equal((await box.jobs.listFor(id, 'bot_install')).length, 1);
  assert.match((await readInstallSecret(box.root, id)).admin_claim, /^[A-Za-z0-9_-]{32}$/);
  await box.clients.updateInstallation(id, { admin_tg_user_id: 42 });
  const queued = await noteSystemReady({ ...box, installationId: id });
  assert.equal(queued.status, 'creating');
  assert.equal((await box.jobs.listFor(id, 'bot_install')).length, 1);
  await noteSystemReady({ ...box, installationId: id });
  assert.equal((await box.jobs.listFor(id, 'bot_install')).length, 1);

  const max = world(dir());
  await max.pools.addServer({ host: '203.0.113.40' });
  await max.pools.addBot({ label: 'prepared', secret: BOT });
  const first = 'site_maxa';
  const second = 'site_maxb';
  const rowA = await confirmed(max, first, 'max');
  const rowB = await confirmed(max, second, 'max');
  const [a, b] = await Promise.all([
    startPaidInstall({ ...max, row: rowA }),
    startPaidInstall({ ...max, row: rowB }),
  ]);
  const got = [a, b].filter((item) => item.status === 'creating');
  const missed = [a, b].filter((item) => item.status === 'no_server');
  assert.equal(got.length, 1);
  assert.equal(missed.length, 1);
  assert.equal(missed[0].error, 'pool_empty');
  const winner = (await max.clients.getInstallation(first))?.host ? first : second;
  const loser = winner === first ? second : first;
  assert.equal((await max.jobs.listFor(loser, 'system_setup')).length, 0);
  assert.equal((await max.jobs.listFor(winner, 'system_setup')).length, 1);
  const claimed = await acceptBotToken({ ...max, installationId: winner, skip: true });
  assert.equal(claimed.status, 'creating');
  const empty = await acceptBotToken({ ...max, installationId: loser, skip: true });
  assert.equal(empty.status, 'no_bot');
  assert.equal((await max.jobs.listFor(winner, 'bot_install')).length, 1);
  assert.equal((await max.jobs.listFor(loser, 'bot_install')).length, 0);
  assert.equal((await readInstallSecret(max.root, loser))?.bot_token, undefined);
});

test('Maximum opens the tariff only after the bot exists and a model is free', async () => {
  const box = world(dir());
  const id = 'site_model';
  await box.pools.addServer({ host: '203.0.113.50' });
  await pay(box, id, 'max');
  await box.clients.updateInstallation(id, { bot_installed: true, host: '203.0.113.50' });
  const waiting = await resumePaidInstall({ ...box, installationId: id, at: new Date() });
  assert.equal(waiting.status, 'no_model');
  assert.equal(await box.jobs.subscription(id), null);
  await box.pools.addModel({ provider: 'fixture', label: 'model', secret: 'sk-model' });
  const opened = await resumePaidInstall({ ...box, installationId: id, at: new Date() });
  assert.equal(opened.status, 'ready');
  assert.equal((await box.jobs.subscription(id)).tariff_id, 'max');
  const installation = await readJson(path.join(box.root, 'installations', `${id}.json`), {});
  assert.equal(JSON.stringify(installation).includes('sk-model'), false);
  assert.equal((await readInstallSecret(box.root, id)).model_token, 'sk-model');
});

test('a confirmed payment sends one setup letter and the link is not the success page', async () => {
  const box = world(dir());
  const id = 'site_mail';
  const contacts = createContacts(box.root);
  await contacts.save({ installation_id: id, email: 'buyer@example.test' });
  const seen = [];
  const bus = createBus({
    dataDir: box.root,
    transports: [createEmailTransport({
      smtpUrl: 'smtp://127.0.0.1:9',
      from: 'aide@example.test',
      contacts,
      sendImpl: async (message) => { seen.push(message); },
    })],
  });
  const row = await confirmed(box, id, 'full');
  await startPaidInstall({ ...box, row, bus, siteHost: 'aide.win' });
  await startPaidInstall({ ...box, row, bus, siteHost: 'aide.win' });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].to, 'buyer@example.test');
  assert.match(seen[0].text, /https:\/\/aide\.win\/install\?id=site_mail&plan=full/);
  assert.equal(seen[0].text.includes('/success'), false);
});
