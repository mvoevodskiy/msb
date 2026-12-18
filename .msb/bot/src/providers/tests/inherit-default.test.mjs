import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inheritDefaultConnection } from '../inherit-default.mjs';
import { loadStore, saveStore, setActive, setSelectedModel } from '../store.mjs';
import { readBotState } from '../paths.mjs';
import { saveState } from '../../state.mjs';
import { isSetupMode } from '../../telegram/auth.mjs';
import { syncExtAuthGate } from '../setup-bypass.mjs';

async function makeHome(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'msb-inherit-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  await fs.mkdir(path.join(home, '.msb', 'bots', 'default'), { recursive: true });
  await fs.mkdir(path.join(home, '.msb', 'bots', 'sales'), { recursive: true });
  return home;
}

test('inherits active Cursor connection, models, efforts, fallbacks without sessions', async t => {
  const home = await makeHome(t);
  const defEnv = { HOME: home, MSB_BOT_ID: 'default', ADMIN_ID: '42' };
  const secEnv = { HOME: home, MSB_BOT_ID: 'sales', ADMIN_ID: '42' };
  await fs.mkdir(path.join(home, '.config', 'cursor'), { recursive: true });
  await fs.writeFile(path.join(home, '.config', 'cursor', 'auth.json'), JSON.stringify({ accessToken: 'tok-cursor' }));
  await saveStore({
    version: 1,
    active: 'cursor',
    disabled: ['openclaw'],
    sessions: { cursor: 'ext:cursor:11111111-1111-1111-1111-111111111111' },
    models: { cursor: 'composer-2' },
    efforts: { codex: 'high' },
    fallbacks: { cursor: ['auto'] },
  }, defEnv, home);
  await saveState({
    engine: 'cc',
    authMode: 'subscription',
    hasSubscriptionAuth: true,
    extAuthBypass: 'cursor',
    ccSessionId: 'ext:cursor:11111111-1111-1111-1111-111111111111',
    ccModel: 'opus',
    ccEffort: 'high',
    permissionMode: 'auto',
    chatId: 100,
  }, defEnv);

  const res = await inheritDefaultConnection(secEnv, home);
  assert.equal(res.inherited, true);
  assert.equal(res.providerId, 'cursor');

  const secStore = await loadStore(secEnv, home);
  assert.equal(secStore.active, 'cursor');
  assert.deepEqual(secStore.disabled, ['openclaw']);
  assert.deepEqual(secStore.models, { cursor: 'composer-2' });
  assert.deepEqual(secStore.efforts, { codex: 'high' });
  assert.deepEqual(secStore.fallbacks, { cursor: ['auto'] });
  assert.deepEqual(secStore.sessions, {}, 'sessions must not be copied');

  const secState = await readBotState(secEnv, home);
  assert.equal(secState.engine, 'cc');
  assert.equal(secState.authMode, 'subscription');
  assert.equal(secState.hasSubscriptionAuth, true);
  assert.equal(secState.extAuthBypass, 'cursor');
  assert.equal(secState.ccModel, 'opus');
  assert.equal(secState.ccEffort, 'high');
  assert.equal(secState.permissionMode, 'auto');
  assert.equal(secState.ccSessionId, undefined, 'ccSessionId must not be copied');
  assert.equal(secState.chatId, undefined, 'chatId must not be copied');
  assert.equal(isSetupMode(secState, secEnv), false, 'secondary bot is immediately smart');

  // syncExtAuthGate keeps it ready
  const gate = await syncExtAuthGate(secEnv, home);
  assert.equal(gate.reason, 'noop');

  // Override on secondary bot does not affect default bot and is preserved on restart
  await fs.mkdir(path.join(home, '.grok'), { recursive: true });
  await fs.writeFile(path.join(home, '.grok', 'auth.json'), JSON.stringify({ 'https://auth.x.ai': { key: 'tok-grok' } }));
  await setActive('grok', secEnv, home);
  await setSelectedModel('grok', 'grok-4.7', secEnv, home);
  await syncExtAuthGate(secEnv, home);

  const again = await inheritDefaultConnection(secEnv, home);
  assert.equal(again.inherited, false);
  assert.equal(again.reason, 'already-initialized');

  const secAfter = await loadStore(secEnv, home);
  assert.equal(secAfter.active, 'grok');
  assert.equal(secAfter.models.grok, 'grok-4.7');
  const defAfter = await loadStore(defEnv, home);
  assert.equal(defAfter.active, 'cursor', 'default bot remains untouched');
  assert.equal(defAfter.models.cursor, 'composer-2');
});

test('inherits OpenAI-compatible connection (keys via provider-env-inherit + model via store)', async t => {
  const home = await makeHome(t);
  const defEnv = { HOME: home, MSB_BOT_ID: 'default', ADMIN_ID: '42' };
  const secEnv = { HOME: home, MSB_BOT_ID: 'sales', ADMIN_ID: '42' };
  await fs.writeFile(path.join(home, '.msb', 'bots', 'default', '.env'),
    'OWNER_USER_ID=42\nOPENAI_COMPAT_API_KEY=sk-compat-12345678\nOPENAI_COMPAT_BASE_URL=https://api.example.com/v1\n');
  await fs.writeFile(path.join(home, '.msb', 'bots', 'sales', '.env'), 'OWNER_USER_ID=42\n');
  await saveStore({ version: 1, active: 'openai', models: { openai: 'gpt-4.1' }, disabled: [] }, defEnv, home);
  await saveState({ engine: 'cc', authMode: 'subscription', hasSubscriptionAuth: true, extAuthBypass: 'openai' }, defEnv);

  const res = await inheritDefaultConnection(secEnv, home);
  assert.equal(res.inherited, true);
  assert.equal(res.providerId, 'openai');
  const secState = await readBotState(secEnv, home);
  assert.equal(secState.extAuthBypass, 'openai');
  assert.equal(isSetupMode(secState, secEnv), false);
});

test('inherits Claude connection from default bot', async t => {
  const home = await makeHome(t);
  const defEnv = { HOME: home, MSB_BOT_ID: 'default', ADMIN_ID: '42' };
  const secEnv = { HOME: home, MSB_BOT_ID: 'sales', ADMIN_ID: '42' };
  await fs.writeFile(path.join(home, '.msb', 'bots', 'default', '.env'),
    'OWNER_USER_ID=42\nCLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-fixture-token\n');
  await fs.writeFile(path.join(home, '.msb', 'bots', 'sales', '.env'), 'OWNER_USER_ID=42\n');
  await saveState({ engine: 'cc', authMode: 'subscription', hasSubscriptionAuth: true, ccModel: 'sonnet' }, defEnv);

  const res = await inheritDefaultConnection(secEnv, home);
  assert.equal(res.inherited, true);
  assert.equal(res.providerId, 'claude');
  const secState = await readBotState(secEnv, home);
  assert.equal(secState.authMode, 'subscription');
  assert.equal(secState.hasSubscriptionAuth, true);
  assert.equal(secState.extAuthBypass, undefined);
  assert.equal(secState.ccModel, 'sonnet');
  assert.equal(isSetupMode(secState, secEnv), false);
});

test('does not inherit when default bot has no configured connection', async t => {
  const home = await makeHome(t);
  const secEnv = { HOME: home, MSB_BOT_ID: 'sales', ADMIN_ID: '42' };
  const res = await inheritDefaultConnection(secEnv, home);
  assert.equal(res.inherited, false);
  assert.equal(res.reason, 'default-not-configured');
  const secState = await readBotState(secEnv, home);
  assert.equal(isSetupMode(secState, secEnv), true);
});

test('does not run for default bot itself or mismatched owner', async t => {
  const home = await makeHome(t);
  const defEnv = { HOME: home, MSB_BOT_ID: 'default', ADMIN_ID: '42' };
  assert.equal((await inheritDefaultConnection(defEnv, home)).reason, 'is-default');

  await fs.writeFile(path.join(home, '.msb', 'bots', 'default', '.env'), 'OWNER_USER_ID=42\n');
  await fs.writeFile(path.join(home, '.msb', 'bots', 'sales', '.env'), 'OWNER_USER_ID=99\n');
  const otherEnv = { HOME: home, MSB_BOT_ID: 'sales', ADMIN_ID: '99' };
  assert.equal((await inheritDefaultConnection(otherEnv, home)).reason, 'owner-mismatch');
});
