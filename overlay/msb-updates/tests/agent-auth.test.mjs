import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAgentAuthStore, cleanFiles } from '../src/pools/agent-auth.mjs';
import {
  buildAuthInstallScript, buildAuthPullScript, buildAuthWipeScript, parseAuthBundle, pullAuthSlots, deliverAuthSlots,
} from '../src/ssh/agent-auth-remote.mjs';

const SECRET = 'cursor-refresh-SECRET-123';
const b64 = (value) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64');
const cursorFiles = (token = SECRET) => [
  { path: '.config/cursor/auth.json', content_b64: b64({ accessToken: 'a-' + token, refreshToken: token }) },
  { path: '.cursor/cli-config.json', content_b64: b64({ version: 1, authInfo: { email: 'me@example.test' }, permissions: { allow: [] } }) },
];

function dir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'msb-agent-auth-'));
}

function bash(script) {
  return execFileSync('bash', ['-s'], { input: script, encoding: 'utf8' });
}

const mode = (file) => (fs.statSync(file).mode & 0o777).toString(8);

test('a login becomes its own 0700 directory, list and summary never carry the tokens', async () => {
  const root = dir();
  const store = createAgentAuthStore(root);
  const one = await store.add({ agent: 'cursor', label: 'acc1', files: cursorFiles() });
  const two = await store.add({ agent: 'cursor', label: 'acc2', files: cursorFiles('other') });
  assert.notEqual(one.id, two.id);
  const slot = path.join(root, 'pools', 'auths', one.id);
  assert.equal(mode(slot), '700');
  assert.equal(mode(path.join(slot, 'home', '.config', 'cursor', 'auth.json')), '600');
  assert.equal(mode(path.join(slot, 'meta.json')), '600');
  const shown = JSON.stringify([await store.list(), await store.summary()]);
  assert.equal(shown.includes(SECRET), false);
  assert.deepEqual((await store.summary()).cursor, { total: 2, available: 2, assigned: 0, dirty: 0 });
});

test('only whitelisted credential files are accepted, the main one is required', () => {
  assert.throws(() => cleanFiles('cursor', [{ path: '.ssh/id_rsa', content_b64: b64('{}') }]), /bad_auth_path/);
  assert.throws(() => cleanFiles('cursor', [{ path: '.cursor/cli-config.json', content_b64: b64({}) }]), /auth_missing_main/);
  assert.throws(() => cleanFiles('cursor', [{ path: '.config/cursor/auth.json', content_b64: b64('not json') }]), /bad_auth_file/);
  assert.throws(() => cleanFiles('vim', []), /bad_agent/);
});

test('claim is one directory per installation and agent, an empty store gives null', async () => {
  const store = createAgentAuthStore(dir());
  const added = await store.add({ agent: 'cursor', files: cursorFiles() });
  const [a, b] = await Promise.all([store.claim('cursor', 'site_a'), store.claim('cursor', 'site_b')]);
  const got = [a, b].filter(Boolean);
  assert.equal(got.length, 1);
  assert.equal(got[0].id, added.id);
  assert.equal(got[0].status, 'assigned');
  const winner = got[0].installation_id;
  assert.equal((await store.claim('cursor', winner)).id, added.id);
  await assert.rejects(store.remove(added.id), /assigned/);
  await assert.rejects(store.release(added.id), /assigned/);
});

test('install script writes 0600 files under the home, merge keeps server settings', async () => {
  const home = dir();
  fs.mkdirSync(path.join(home, '.cursor'), { mode: 0o755 });
  fs.writeFileSync(path.join(home, '.cursor', 'cli-config.json'), JSON.stringify({ model: 'auto', authInfo: { email: 'old' } }));
  const out = bash(buildAuthInstallScript({
    home, user: '',
    files: cursorFiles().map((file) => ({ ...file, merge: file.path === '.cursor/cli-config.json' ? ['authInfo'] : null })),
  }));
  assert.match(out, /MSB_AUTH_SET 2/);
  assert.equal(out.includes(SECRET), false);
  const auth = path.join(home, '.config', 'cursor', 'auth.json');
  assert.equal(JSON.parse(fs.readFileSync(auth, 'utf8')).refreshToken, SECRET);
  assert.equal(mode(auth), '600');
  assert.equal(mode(path.join(home, '.config')), '700');
  const config = JSON.parse(fs.readFileSync(path.join(home, '.cursor', 'cli-config.json'), 'utf8'));
  assert.equal(config.model, 'auto');
  assert.equal(config.authInfo.email, 'me@example.test');
});

test('server delete: fresh tokens come back, sessions stay behind, the slot is available again', async () => {
  const root = dir();
  const home = dir();
  const store = createAgentAuthStore(root);
  const added = await store.add({ agent: 'cursor', files: cursorFiles() });
  const slot = await store.claim('cursor', 'site_x', { host: '203.0.113.5' });
  const run = async (script) => {
    const local = script
      .replace(/HOME = "\/home\/client"/, 'HOME = ' + JSON.stringify(home))
      .replace(/USER = "client"/, 'USER = ""')
      .replace(/systemctl stop [^\n]*\n/, '');
    return { ok: true, stdout: bash(local) };
  };
  const delivered = await deliverAuthSlots({ store, slots: [slot], run, host: '203.0.113.5' });
  assert.equal(delivered.ok, true);
  // На сервере токен обновился, агент накопил чаты и свои настройки.
  fs.writeFileSync(path.join(home, '.config', 'cursor', 'auth.json'), JSON.stringify({ accessToken: 'x', refreshToken: 'ROTATED' }));
  fs.mkdirSync(path.join(home, '.cursor', 'chats', 'c1'), { recursive: true });
  fs.writeFileSync(path.join(home, '.cursor', 'chats', 'c1', 'store.db'), 'client chat');
  const cfg = path.join(home, '.cursor', 'cli-config.json');
  fs.writeFileSync(cfg, JSON.stringify({ authInfo: { email: 'me@example.test' }, permissions: { allow: ['Shell(rm)'] } }));

  const pulled = await pullAuthSlots({ store, installationId: 'site_x', run });
  assert.deepEqual(pulled, { ok: true, returned: [added.id], dirty: [] });
  const meta = (await store.list())[0];
  assert.equal(meta.status, 'available');
  assert.equal(meta.installation_id, null);
  const back = (await store.bundle(added.id)).files;
  const auth = JSON.parse(Buffer.from(back.find((f) => f.path === '.config/cursor/auth.json').content_b64, 'base64'));
  assert.equal(auth.refreshToken, 'ROTATED');
  const config = JSON.parse(Buffer.from(back.find((f) => f.path === '.cursor/cli-config.json').content_b64, 'base64'));
  assert.deepEqual(config.permissions, { allow: [] });
  assert.equal(fs.readdirSync(path.join(root, 'pools', 'auths', added.id, 'home', '.cursor')).includes('chats'), false);
  assert.equal(fs.existsSync(path.join(home, '.config', 'cursor', 'auth.json')), false);
  assert.equal(fs.existsSync(path.join(home, '.cursor', 'chats')), false);
});

test('an unreachable server blocks the delete; force marks the slot dirty', async () => {
  const store = createAgentAuthStore(dir());
  const added = await store.add({ agent: 'grok', files: [{ path: '.grok/auth.json', content_b64: b64({ token: SECRET }) }] });
  await store.claim('grok', 'site_y');
  await store.markDelivered(added.id, {});
  const down = async () => ({ ok: false, stdout: '' });
  assert.deepEqual(await pullAuthSlots({ store, installationId: 'site_y', run: down }), { ok: false, error: 'auth_pull_failed', returned: [], dirty: [] });
  assert.equal((await store.list())[0].status, 'assigned');
  const forced = await pullAuthSlots({ store, installationId: 'site_y', run: down, force: true });
  assert.deepEqual(forced.dirty, [added.id]);
  assert.equal((await store.list())[0].status, 'dirty');
  await store.release(added.id);
  assert.equal((await store.list())[0].status, 'available');
  await store.remove(added.id);
  assert.equal((await store.list()).length, 0);
});

test('an undelivered slot returns without touching the server', async () => {
  const store = createAgentAuthStore(dir());
  await store.add({ agent: 'cursor', files: cursorFiles() });
  await store.claim('cursor', 'site_z');
  let called = 0;
  const pulled = await pullAuthSlots({ store, installationId: 'site_z', run: async () => { called += 1; return { ok: false }; } });
  assert.equal(pulled.ok, true);
  assert.equal(called, 0);
  assert.equal((await store.list())[0].status, 'available');
});

test('pull and wipe scripts carry no secrets, the bundle line parses', () => {
  const pull = buildAuthPullScript({ agents: ['cursor', 'codex'] });
  assert.match(pull, /systemctl stop 'msb-bot@\*'/);
  assert.match(buildAuthPullScript({ seatUser: 's12', agents: ['cursor'] }), /msb-seat@s12/);
  assert.match(buildAuthWipeScript({ agents: ['codex'] }), /\.codex\/sessions/);
  assert.throws(() => buildAuthPullScript({ seatUser: 'root', agents: ['cursor'] }), /bad seat/);
  assert.deepEqual(parseAuthBundle('noise\nMSB_AUTH_BUNDLE ' + b64([{ path: 'a', content_b64: 'e30=' }])), [{ path: 'a', content_b64: 'e30=' }]);
  assert.equal(parseAuthBundle('nothing'), null);
});
