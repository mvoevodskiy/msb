/**
 * Read-only AI key inherit from bots/default for additional bots.
 * [Contract](./reference/parity-env-provider-inherit-contract.txt).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { hasClaudeAuth } from '../src/state.mjs';
import { isSetupMode } from '../src/telegram/auth.mjs';
import {
  peekEnvKeyChain,
  readEnvKeyChain,
  resolveClaudeCreds,
} from '../shared/provider-env-inherit.mjs';

async function fixture() {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'msb-inherit-'));
  const root = path.join(home, '.msb');
  await fs.mkdir(path.join(root, 'bots/default'), { recursive: true });
  await fs.mkdir(path.join(root, 'bots/extra'), { recursive: true });
  await fs.writeFile(
    path.join(root, 'bots/default/.env'),
    [
      'ADMIN_ID=42',
      'CLAUDE_CODE_OAUTH_TOKEN=oauth-from-default-token',
      'CURSOR_API_KEY=cursor-from-default-abcdef',
      'BOT_TOKEN=default-telegram-token',
    ].join('\n') + '\n',
    { mode: 0o600 },
  );
  await fs.writeFile(path.join(root, 'bots/extra/.env'), 'OWNER_USER_ID=42\nBOT_TOKEN=extra-telegram-token\n', { mode: 0o600 });
  return { home, root, extra: { HOME: home, MSB_BOT_ID: 'extra' }, main: { HOME: home, MSB_BOT_ID: 'default' } };
}

test('additional bot peeks Claude oauth from default without process env', async () => {
  const { home, extra } = await fixture();
  assert.equal(peekEnvKeyChain('CLAUDE_CODE_OAUTH_TOKEN', extra, home), 'oauth-from-default-token');
  assert.equal(await readEnvKeyChain('CURSOR_API_KEY', extra, home), 'cursor-from-default-abcdef');
  assert.equal(resolveClaudeCreds(extra, home).ok, true);
  assert.equal(hasClaudeAuth(extra), true);
  assert.equal(isSetupMode({}, extra), false);
});

test('own override beats default inherit', async () => {
  const { home, root, extra } = await fixture();
  await fs.writeFile(
    path.join(root, 'bots/extra/.env'),
    'OWNER_USER_ID=42\nBOT_TOKEN=extra-telegram-token\nCLAUDE_CODE_OAUTH_TOKEN=oauth-extra-own\n',
    { mode: 0o600 },
  );
  assert.equal(peekEnvKeyChain('CLAUDE_CODE_OAUTH_TOKEN', extra, home), 'oauth-extra-own');
  assert.equal(resolveClaudeCreds(extra, home).oauth, 'oauth-extra-own');
});

test('BOT_TOKEN is not inherited from default', async () => {
  const { home, extra } = await fixture();
  assert.equal(await readEnvKeyChain('BOT_TOKEN', extra, home), 'extra-telegram-token');
  assert.equal(peekEnvKeyChain('BOT_TOKEN', extra, home), 'extra-telegram-token');
});

test('default bot does not recurse into itself for inherit step', async () => {
  const { home, main } = await fixture();
  assert.equal(peekEnvKeyChain('CLAUDE_CODE_OAUTH_TOKEN', main, home), 'oauth-from-default-token');
  assert.equal(hasClaudeAuth(main), true);
});

test('missing keys stay empty without inventing auth', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'msb-inherit-empty-'));
  await fs.mkdir(path.join(home, '.msb/bots/extra'), { recursive: true });
  const env = { HOME: home, MSB_BOT_ID: 'extra' };
  assert.equal(resolveClaudeCreds(env, home).ok, false);
  assert.equal(hasClaudeAuth(env), false);
  assert.equal(isSetupMode({}, env), true);
});

test('default credentials require a matching effective owner', async t => {
  const { home, root, extra } = await fixture();
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const file = path.join(root, 'bots/extra/.env');
  for (const [contents, env] of [
    ['OWNER_USER_ID=43\n', extra],
    ['OWNER_USER_ID=42\n', { ...extra, ADMIN_ID: '43' }],
    ['ADMIN_ID=invalid\nOWNER_USER_ID=42\n', extra],
    ['', extra],
  ]) {
    await fs.writeFile(file, contents);
    assert.equal(await readEnvKeyChain('CURSOR_API_KEY', env, home), '');
    assert.equal(resolveClaudeCreds(env, home).ok, false);
  }
  await fs.unlink(file);
  assert.equal(await readEnvKeyChain('CURSOR_API_KEY', { ...extra, ADMIN_ID: '42' }, home), 'cursor-from-default-abcdef');
});

test('Claude local credentials beat different inherited credential spellings', async t => {
  const { home, root, extra } = await fixture();
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  await fs.appendFile(path.join(root, 'bots/default/.env'), 'ANTHROPIC_API_KEY=default-key\n');
  await fs.appendFile(path.join(root, 'bots/extra/.env'), 'IIA_ANTHROPIC_API_KEY=local-key\n');
  assert.deepEqual(resolveClaudeCreds(extra, home), { oauth: '', anthropic: 'local-key', ok: true });
});

test('Claude does not send a donor credential to a different custom endpoint or combine it with local auth', async t => {
  const { home, root, extra } = await fixture();
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const local = path.join(root, 'bots/extra/.env');
  const donor = path.join(root, 'bots/default/.env');
  const ownEndpoint = 'https://own.invalid/v1';
  const donorEndpoint = 'https://donor.invalid/v1';
  const absent = { oauth: '', anthropic: '', ok: false };
  await fs.appendFile(donor, 'ANTHROPIC_API_KEY=default-key\n');

  assert.deepEqual(resolveClaudeCreds({ ...extra, ANTHROPIC_BASE_URL: ownEndpoint }, home), absent);
  assert.deepEqual(resolveClaudeCreds({ ...extra, ANTHROPIC_AUTH_TOKEN: 'local-auth' }, home), {
    oauth: '', anthropic: '', ok: true,
  });
  await fs.appendFile(local, 'ANTHROPIC_BASE_URL=' + ownEndpoint + '\n');
  assert.deepEqual(resolveClaudeCreds(extra, home), absent);
  await fs.appendFile(local, 'ANTHROPIC_API_KEY=local-key\n');
  assert.deepEqual(resolveClaudeCreds({ ...extra, ANTHROPIC_BASE_URL: ownEndpoint }, home), {
    oauth: '', anthropic: 'local-key', ok: true,
  });
  assert.deepEqual(resolveClaudeCreds(extra, home), absent);

  await fs.writeFile(local, 'OWNER_USER_ID=42\n');
  await fs.appendFile(donor, 'ANTHROPIC_BASE_URL=' + donorEndpoint + '\n');
  assert.deepEqual(resolveClaudeCreds(extra, home), absent);
  assert.deepEqual(resolveClaudeCreds({ ...extra, ANTHROPIC_BASE_URL: ownEndpoint }, home), absent);

  const picked = resolveClaudeCreds({
    ...extra, ANTHROPIC_BASE_URL: ownEndpoint, ANTHROPIC_API_KEY: 'own-process-key',
  }, home);
  assert.deepEqual(picked, { oauth: '', anthropic: 'own-process-key', ok: true });
});
