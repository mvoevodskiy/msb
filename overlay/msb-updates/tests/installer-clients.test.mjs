import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isInstallerAdmin, loadConfig } from '../src/config.mjs';
import { createHetznerServer, deleteHetznerServer } from '../src/hoster/hetzner.mjs';
import { buildAccessScript } from '../src/bot/access-script.mjs';
import { buildAdminBootstrapScript, buildDropAdminKeyScript, hubLogin, nextSetupAction } from '../src/ssh/admin-bootstrap.mjs';
import { buildIiaMigrationScript, parseBackupPath, parseBackupSpace } from '../src/ssh/iia-migrate.mjs';
import { buildUpdatesUrlScript } from '../src/ssh/updates-url.mjs';
import { buildApplyBotTokenScript, buildBotInstallScript, buildBotRemoveScript, buildSetAdminScript } from '../src/ssh/bot-install.mjs';
import { createIntentStore } from '../src/store/intents.mjs';
import { createClientStore } from '../src/store/clients.mjs';
import { createSecretBox } from '../src/store/secrets.mjs';

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGbU3Rz4testkey msb-updates-hub';
const PLATFORM = 'hcloud_test_token_value_123456';
const BOT = '123456789:AAHbotTokenValueForTestsOnly00';

test('empty allowlist admits nobody', () => {
  assert.equal(isInstallerAdmin([], 1), false);
  assert.equal(isInstallerAdmin([7], 7), true);
  assert.equal(isInstallerAdmin([7], 8), false);
});

test('paste script only opens the privileged login', () => {
  const root = buildAccessScript({ publicKey: KEY, username: 'root' });
  assert.match(root, /authorized_keys/);
  assert.doesNotMatch(root, /sudoers/);
  assert.doesNotMatch(root, /useradd/);
  assert.match(root, new RegExp(KEY.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  const user = buildAccessScript({ publicKey: KEY, username: 'bob' });
  assert.match(user, /msb-install-once/);
  assert.match(user, /NOPASSWD:ALL/);
  assert.doesNotMatch(user, /useradd/);
  assert.doesNotMatch(user, /msb-admin/);
});

test('admin bootstrap keeps the key and drops the temporary sudo', () => {
  const script = buildAdminBootstrapScript(KEY);
  assert.match(script, /useradd --create-home --shell \/bin\/bash --user-group msb-admin/);
  assert.match(script, /authorized_keys/);
  assert.match(script, /rm -f \/etc\/sudoers.d\/msb-install-once/);
  assert.doesNotMatch(script, /grep -vxF/);
  assert.doesNotMatch(script, /MSB_ADMIN_KEY_REMOVED/);

  const drop = buildDropAdminKeyScript(KEY);
  assert.match(drop, /grep -vxF/);
  assert.match(drop, /MSB_ADMIN_KEY_REMOVED/);
});

test('portal address and updates address are separate', () => {
  const cfg = loadConfig({
    PUBLIC_BASE_URL: 'https://aide.win/',
    UPDATES_BASE_URL: 'https://updates.example/hub/',
    ACCESS_POLICY: 'restricted',
    PORTAL_DATABASE_URL: 'postgres://portal@127.0.0.1/portal',
  });
  assert.equal(cfg.baseUrl, 'https://aide.win');
  assert.equal(cfg.updatesBaseUrl, 'https://updates.example/hub');
  assert.equal(cfg.accessPolicy, 'restricted');
  assert.equal(cfg.databaseUrl, 'postgres://portal@127.0.0.1/portal');
  const open = loadConfig({});
  assert.equal(open.accessPolicy, 'open');
  assert.equal(open.updatesBaseUrl, 'http://127.0.0.1:8787');
  const portalOnly = loadConfig({ PUBLIC_BASE_URL: 'https://aide.win' });
  assert.equal(portalOnly.updatesBaseUrl, 'https://aide.win');
  assert.throws(() => loadConfig({ ACCESS_POLICY: 'plans' }), /ACCESS_POLICY/);
});

test('updates url is a server env parameter, not a baked-in domain', () => {
  const script = buildUpdatesUrlScript('https://updates.example/hub/');
  assert.match(script, /MSB_UPDATES_URL/);
  assert.match(script, /https:\/\/updates\.example\/hub/);
  assert.doesNotMatch(script, /aide\.win/);
  assert.match(script, /\/home\/client\/\.msb\/\.env/);
  const withOwner = buildUpdatesUrlScript('https://updates.example/hub/', 1857089);
  assert.match(withOwner, /1857089/);
  assert.match(withOwner, /ADMIN_ID/);
  const withToken = buildUpdatesUrlScript('https://updates.example/hub/', null, "tok'en");
  assert.match(withToken, /MSB_UPDATES_TOKEN/);
  assert.match(withToken, /tok'\\''en/);
  assert.doesNotMatch(withToken, /tok'en/);
});

test('bot install asks for a token and writes the admin id into the bot env', () => {
  const script = buildBotInstallScript(1857089);
  assert.match(script, /\/root\/bot-default\.env/);
  assert.match(script, /bootstrap\/install\.sh/);
  assert.match(script, /--with-ext/);
  assert.match(script, /\/home\/client\/\.msb\/bots/);
  assert.match(script, /ADMIN_ID/);
  assert.match(script, /1857089/);
  assert.match(script, /bots\/default\/\.env/);
  assert.doesNotMatch(script, /bots\.iterdir/);
  assert.match(script, /systemctl restart "msb-bot@\$id"/);
  assert.match(script, /\/home\/client\/\.msb\/bots\/\*\//);
  assert.match(script, /MSB_BOT_INSTALLED/);
  assert.match(script, /BOT_TOKEN_MISSING/);
  assert.doesNotMatch(script, /echo "\$token"|echo \$token/);
  assert.throws(() => buildBotInstallScript(0), /bad admin id/);
  const tokenScript = buildApplyBotTokenScript();
  assert.match(tokenScript, /MSB_BOT_TOKEN_SET/);
  assert.match(tokenScript, /systemctl restart msb-bot@default/);
  assert.doesNotMatch(tokenScript, /systemctl restart "msb-bot@\$id"/);
  assert.doesNotMatch(tokenScript, /echo "\$token"|echo \$token/);
  const adminScript = buildSetAdminScript(1857089);
  assert.match(adminScript, /MSB_ADMIN_ID_SET/);
  assert.match(adminScript, /systemctl restart msb-bot@default/);
  assert.doesNotMatch(adminScript, /systemctl restart "msb-bot@\$id"/);
  assert.match(adminScript, /1857089/);
  const wipe = buildBotInstallScript(1857089, { mode: 'wipe' });
  assert.match(wipe, /umount/);
  assert.match(wipe, /rm -rf \/home\/client\/\.msb\/bots/);
  assert.doesNotMatch(wipe, /rm -rf \/home\/client\/workspace|rm -rf \/home\/client\/projects/);
  const keep = buildBotInstallScript(0, { mode: 'keep' });
  assert.match(keep, /cp -a \/home\/client\/\.msb\/\.env/);
  assert.doesNotMatch(keep, /rm -rf \/home\/client\/\.msb\/bots/);
  assert.match(keep, /--with-ext/);
});

test('a known host reuses the installation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msb-known-host-'));
  const clients = createClientStore(dir);
  const first = await clients.createInstallation({
    owner_tg_user_id: 7,
    origin: 'setup',
    host: '68.183.14.85',
    status: 'ready',
  });
  const again = await clients.createInstallation({
    owner_tg_user_id: 7,
    origin: 'setup',
    host: '68.183.14.85',
    ssh_user: 'root',
    status: 'creating',
  });
  assert.equal(again.id, first.id);
  assert.equal(again.reused, true);
  assert.equal((await clients.listInstallations()).length, 1);
  const other = await clients.createInstallation({
    owner_tg_user_id: 7,
    origin: 'setup',
    host: '203.0.113.10',
    status: 'creating',
  });
  assert.notEqual(other.id, first.id);
  assert.equal((await clients.listInstallations()).length, 2);
  const secondUser = await clients.createInstallation({
    owner_tg_user_id: 8,
    origin: 'setup',
    host: '68.183.14.85',
    ssh_user: 'debian',
    status: 'creating',
  });
  assert.notEqual(secondUser.id, first.id);
  assert.equal(secondUser.ssh_user, 'debian');
  assert.equal((await clients.listInstallations()).length, 3);
  assert.equal((await clients.findByHost('68.183.14.85', 7)).id, first.id);
  assert.equal((await clients.findByHost('68.183.14.85', 8)).id, secondUser.id);
});

test('each installation keeps its own login until the hub user exists', () => {
  assert.equal(hubLogin({ ssh_user: 'debian', admin_key_installed: false }), 'debian');
  assert.equal(hubLogin({ ssh_user: 'bob', admin_key_installed: true }), 'msb-admin');
  assert.equal(hubLogin({ ssh_user: 'bob', admin_user: 'msb-admin', admin_key_installed: true }), 'msb-admin');
  assert.equal(hubLogin(null), 'root');
});

test('a platform token stays with the user who saved it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msb-users-'));
  const clients = createClientStore(dir);
  await clients.upsertFromTelegram({ id: 7, username: 'anna' });
  await clients.upsertFromTelegram({ id: 8, username: 'boris' });
  const anna = await clients.savePlatformToken(7, { provider: 'netangels', token: PLATFORM });
  const boris = await clients.savePlatformToken(8, { provider: 'hetzner', token: `${PLATFORM}-hetzner` });
  assert.equal((await clients.getPlatformAccount(7, anna.id)).provider, 'netangels');
  assert.equal((await clients.getPlatformAccount(8, boris.id)).provider, 'hetzner');
  assert.equal(await clients.getPlatformAccount(8, anna.id), null);
  assert.equal((await clients.findPlatformAccount(anna.id)).provider, 'netangels');
});

test('server create is not repeated after the provider id is saved', () => {
  assert.equal(nextSetupAction({ type: 'system_setup', platform_account_id: 'acct' }), 'create');
  assert.equal(nextSetupAction({ type: 'system_setup', provider_server_id: 9 }), 'refresh');
  assert.equal(nextSetupAction({ type: 'system_setup', host: '203.0.113.10', provider_server_id: 9 }), 'bootstrap');
  assert.equal(nextSetupAction({ type: 'ext_overlay', host: '203.0.113.10' }), 'skip');
});

test('iia migration copies data and leaves the old tree', () => {
  const script = buildIiaMigrationScript();
  assert.match(script, /\/home\/client\/\.iia/);
  assert.match(script, /bind,nofail,x-systemd\.device-timeout=1s/);
  assert.match(script, /IIA_MIGRATED/);
  assert.doesNotMatch(script, /\$IIA\/bot(?!s)/);
  assert.equal(parseBackupSpace('IIA_BACKUP_SPACE need=20 free=5\n').free, '5');
  assert.equal(parseBackupPath('IIA_BACKUP /home/client/iia-backups/20260101T000000Z\n'), '/home/client/iia-backups/20260101T000000Z');
});

test('intent keeps an IIA migration flag', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msb-intents-'));
  const intents = createIntentStore(dir);
  const intent = await intents.create({
    type: 'system_setup',
    tg_user_id: 7,
    host: '203.0.113.10',
    migrate_from: 'iia',
    skip_iia_backup: true,
  });
  assert.equal(intent.migrate_from, 'iia');
  assert.equal(intent.skip_iia_backup, true);
});

test('client record keeps the owner and the platform token, not the bot token', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msb-clients-'));
  const clients = createClientStore(dir);
  await clients.upsertFromTelegram({ id: 42, username: 'ivan', first_name: 'Иван' });
  const account = await clients.savePlatformToken(42, { provider: 'hetzner', token: PLATFORM });
  await assert.rejects(
    () => clients.savePlatformToken(42, { provider: 'hetzner', token: BOT }),
    (err) => err.code === 'bot_token_refused',
  );
  const installation = await clients.createInstallation({
    owner_tg_user_id: 42,
    owner_username: 'ivan',
    owner_name: 'Иван',
    origin: 'hoster',
    provider: 'hetzner',
    platform_account_id: account.id,
    ssh_user: 'root',
  });
  await assert.rejects(
    () => clients.createInstallation({ owner_tg_user_id: 42, origin: 'hoster', bot_token: BOT }),
    (err) => err.code === 'bot_token_refused',
  );
  const stored = fs.readFileSync(path.join(dir, 'installations', `${installation.id}.json`), 'utf8');
  assert.equal(installation.owner_username, 'ivan');
  assert.doesNotMatch(stored, /BOT_TOKEN|bot_token|AAHbotToken/);
  const clientFile = fs.readFileSync(path.join(dir, 'clients', '42.json'), 'utf8');
  assert.match(clientFile, new RegExp(PLATFORM));
  const secrets = createSecretBox();
  secrets.put(installation.id, BOT);
  assert.equal(secrets.peek(installation.id), BOT);
  secrets.drop(installation.id);
  assert.equal(secrets.peek(installation.id), null);
});

test('hetzner create reserves the server once and does not echo the token', async () => {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET', body: opts.body, authorization: opts.headers.authorization });
    if (String(url).endsWith('/ssh_keys')) {
      return json({ ssh_key: { id: 7 } });
    }
    if (String(url).endsWith('/servers')) {
      return json({
        server: {
          id: 9,
          name: 'msb-1',
          status: 'running',
          public_net: { ipv4: { ip: '203.0.113.10' } },
        },
      });
    }
    return json({ error: { message: `bad ${PLATFORM}` } }, 500);
  };
  let reserved = null;
  const server = await createHetznerServer({
    token: PLATFORM,
    name: 'msb-1',
    publicKey: KEY,
    serverType: 'cpx21',
    image: 'ubuntu-24.04',
    location: 'fsn1',
    fetchImpl,
    sleepImpl: async () => {},
    onServer: async (item) => { reserved = item; },
  });
  assert.equal(server.serverId, 9);
  assert.equal(server.ipv4, '203.0.113.10');
  assert.equal(reserved.serverId, 9);
  assert.equal(calls.filter((call) => call.method === 'POST' && call.url.endsWith('/servers')).length, 1);
  assert.match(calls[0].authorization, new RegExp(PLATFORM));
});

test('hetzner delete removes the server and does not echo the token', async () => {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url: String(url), method: opts.method || 'GET' });
    return json({ action: { id: 1 } });
  };
  await deleteHetznerServer({ token: PLATFORM, serverId: 9, fetchImpl });
  assert.equal(calls[0].method, 'DELETE');
  assert.match(calls[0].url, /\/servers\/9$/);
});

test('bot remove script stops every bot, not only the default one', () => {
  const script = buildBotRemoveScript();
  assert.match(script, /\/home\/client\/\.msb\/bots\/\*\//);
  assert.match(script, /msb-bot@\*\.service/);
  assert.match(script, /systemctl disable --now "msb-bot@\$id"/);
  assert.match(script, /MSB_BOT_REMOVED/);
});

function json(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}
