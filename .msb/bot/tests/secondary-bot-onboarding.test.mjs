/**
 * Secondary bot onboarding: connection inheritance from default + role & tasks introduction.
 * Verifies:
 * - inherited connection makes secondary bot immediately smart (skips setupScreen)
 * - secondary bot starts role & tasks introduction even when shared workspace is bootstrapped
 * - role prompt includes known owner context & team roster, does not re-ask owner basics
 * - saving ROLE.md completes role intro, writes .role-bootstrapped, preserves USER.md/SOUL.md
 * - fallback after 8 turns extracts role summary and writes ROLE.md
 * - already-configured secondary bots (custom ROLE.md or prior session) do not re-trigger
 * - main bot (default) keeps standard owner onboarding unchanged
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadState, saveState } from '../src/state.mjs';
import { isSetupMode } from '../src/telegram/auth.mjs';
import { ensureRoleFile, readRole, roleFile } from '../src/bots/team.mjs';
import { inheritDefaultConnection } from '../src/providers/inherit-default.mjs';
import { saveStore } from '../src/providers/store.mjs';
import {
  ROLE_MARKER,
  roleBootstrapReady,
  roleIdentityExists,
  roleMarkerExists,
} from '../src/agent/bootstrap-workspace.mjs';
import {
  BOOTSTRAP_GREETING,
  ROLE_BOOTSTRAP_GREETING,
  buildRoleIntroPrompt,
  introductionGreeting,
  isSecondaryBot,
  maybeStartIntroduction,
  needsCodexIntroduction,
  resetGreetedIntroductionScopes,
  runCodexBootstrap,
} from '../src/agent/codex-bootstrap.mjs';

async function setupMultiBotEnv(t) {
  resetGreetedIntroductionScopes();
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'msb-sec-intro-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const workspace = path.join(home, 'workspace');
  await fs.mkdir(workspace, { recursive: true });
  await fs.mkdir(path.join(home, '.msb', 'bots', 'default'), { recursive: true });
  await fs.mkdir(path.join(home, '.msb', 'bots', 'sales'), { recursive: true });
  // Shared workspace already bootstrapped by default bot
  await fs.writeFile(path.join(workspace, '.iia-bootstrapped'), '2026-12-18T00:00:00Z\n');
  await fs.writeFile(path.join(workspace, 'USER.md'), '# Владелец\nИмя: Михаил\nЗанимается автоматизацией и кемперами.\n');
  await fs.writeFile(path.join(workspace, 'SOUL.md'), '# Личность\nОригинальный SOUL владельца.\n');
  await fs.writeFile(path.join(home, '.msb', 'bots', 'default', '.env'), 'BOT_TOKEN=1:def\nOWNER_USER_ID=42\n');
  await fs.writeFile(path.join(home, '.msb', 'bots', 'sales', '.env'), 'BOT_TOKEN=2:sales\nOWNER_USER_ID=42\n');
  await fs.writeFile(
    path.join(home, '.msb', 'bots', 'default', 'ROLE.md'),
    '# Роль бота\n\nИмя: Главный\nЗона ответственности: общие задачи и разработка\n'
  );
  const defEnv = { HOME: home, MSB_WORKSPACE_DIR: workspace, MSB_BOT_ID: 'default', ADMIN_ID: '42' };
  const secEnv = { HOME: home, MSB_WORKSPACE_DIR: workspace, MSB_BOT_ID: 'sales', ADMIN_ID: '42' };
  return { home, workspace, defEnv, secEnv };
}

test('secondary bot inherits Cursor from default and runs role & tasks introduction', async t => {
  const { home, workspace, defEnv, secEnv } = await setupMultiBotEnv(t);
  // Default bot has Cursor configured
  await fs.mkdir(path.join(home, '.config', 'cursor'), { recursive: true });
  await fs.writeFile(path.join(home, '.config', 'cursor', 'auth.json'), JSON.stringify({ accessToken: 'cur-tok' }));
  await saveStore({ version: 1, active: 'cursor', models: { cursor: 'auto' }, disabled: [] }, defEnv, home);
  await saveState({ engine: 'cc', authMode: 'subscription', hasSubscriptionAuth: true, extAuthBypass: 'cursor' }, defEnv);

  // Secondary bot starts up: ensureRoleFile creates template, inheritDefaultConnection inherits Cursor
  await ensureRoleFile(secEnv);
  const inh = await inheritDefaultConnection(secEnv, home);
  assert.equal(inh.inherited, true);
  assert.equal(inh.providerId, 'cursor');

  const state = (await loadState(secEnv)).state;
  assert.equal(isSetupMode(state, secEnv), false, 'skips setupScreen immediately');
  assert.equal(isSecondaryBot(secEnv), true);
  assert.equal(isSecondaryBot(defEnv), false);
  assert.equal(introductionGreeting(secEnv), ROLE_BOOTSTRAP_GREETING);
  assert.equal(introductionGreeting(defEnv), BOOTSTRAP_GREETING);
  assert.equal(await roleIdentityExists(secEnv), false, 'template ROLE.md is not customized yet');
  assert.equal(await needsCodexIntroduction(state, '42:42:0', secEnv), true, 'secondary bot needs role intro despite bootstrapped workspace');
  assert.equal(await needsCodexIntroduction((await loadState(defEnv)).state, '42:42:0', defEnv), false, 'default bot already bootstrapped');

  // Auto-greeting sends ROLE_BOOTSTRAP_GREETING once
  const sent = [];
  const fakeBot = { api: { sendMessage: async (chatId, text) => { sent.push({ chatId, text }); } } };
  assert.equal(await maybeStartIntroduction(fakeBot, { chatId: 42, userId: 42, env: secEnv }), true);
  assert.equal(await maybeStartIntroduction(fakeBot, { chatId: 42, userId: 42, env: secEnv }), false);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, ROLE_BOOTSTRAP_GREETING);

  // Verify role intro prompt includes owner context and team roster
  const promptText = await buildRoleIntroPrompt({ workspace, env: secEnv });
  assert.match(promptText, /Михаил/);
  assert.match(promptText, /общие задачи и разработка/);
  assert.match(promptText, /ROLE\.md/);
  assert.match(promptText, /НЕ знакомься с владельцем заново/);

  // Run role introduction: turn 1 clarifies, turn 2 writes ROLE.md and completes
  const calls = [];
  const sid = 'ext:cursor:22222222-2222-2222-2222-222222222222';
  const runner = async (opts) => {
    calls.push(opts);
    if (calls.length === 1) {
      return { text: 'Понял, давай уточним ограничения.', sessionId: sid, providerId: 'cursor', isError: false };
    }
    await fs.writeFile(
      roleFile('sales', secEnv),
      '# Роль бота\n\nИмя: Продажник\nЗона ответственности: входящие лиды и расчёт смет\n\n## Что делает\n- Отвечает на заявки\n'
    );
    return { text: 'Роль сохранена, готов к работе!', sessionId: sid, providerId: 'cursor', isError: false };
  };

  const turn1 = await runCodexBootstrap({ scope: '42:42:0', prompt: 'Ты помогаешь с продажами и лидами', env: secEnv, runner });
  assert.equal(turn1.ok, true);
  assert.equal(turn1.bootstrap, true);
  assert.equal(turn1.bootstrapComplete, false);
  assert.match(calls[0].systemPrompt, /дополнительный бот/);

  const turn2 = await runCodexBootstrap({ scope: '42:42:0', prompt: 'Тон деловой, скидки больше 10% согласуй со мной', env: secEnv, runner });
  assert.equal(turn2.ok, true);
  assert.equal(turn2.bootstrap, true);
  assert.equal(turn2.bootstrapComplete, true);
  assert.equal(calls.length, 2, 'no extra summary call when ROLE.md was written directly');

  // Verify completion artifacts and non-destructive workspace preservation
  assert.equal(await roleMarkerExists(secEnv), true);
  assert.equal(await roleBootstrapReady(secEnv), true);
  const afterState = (await loadState(secEnv)).state;
  assert.equal(afterState.ccSessionId, sid, 'session retained for normal work');
  assert.equal(afterState.codexServiceSetup, undefined, 'secondary bot skips service setup card');
  assert.equal(await needsCodexIntroduction(afterState, '42:42:0', secEnv), false, 'never re-triggers');
  assert.equal(await fs.readFile(path.join(workspace, 'USER.md'), 'utf8'), '# Владелец\nИмя: Михаил\nЗанимается автоматизацией и кемперами.\n');
  assert.equal(await fs.readFile(path.join(workspace, 'SOUL.md'), 'utf8'), '# Личность\nОригинальный SOUL владельца.\n');
  assert.match(await readRole('sales', secEnv), /входящие лиды и расчёт смет/);
});

test('secondary bot with inherited Claude auth needs role intro without claudeIntroPending', async t => {
  const { home, defEnv, secEnv } = await setupMultiBotEnv(t);
  await fs.writeFile(
    path.join(home, '.msb', 'bots', 'default', '.env'),
    'BOT_TOKEN=1:def\nOWNER_USER_ID=42\nCLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-sec-test\n'
  );
  await saveState({ engine: 'cc', authMode: 'subscription', hasSubscriptionAuth: true }, defEnv);
  await ensureRoleFile(secEnv);
  const inh = await inheritDefaultConnection(secEnv, home);
  assert.equal(inh.inherited, true);
  assert.equal(inh.providerId, 'claude');
  const secState = (await loadState(secEnv)).state;
  assert.equal(await needsCodexIntroduction(secState, '42:42:0', secEnv), true);
});

test('secondary bot fallback after 8 turns extracts role summary and writes ROLE.md', async t => {
  const { home, secEnv } = await setupMultiBotEnv(t);
  await ensureRoleFile(secEnv);
  await saveState({ engine: 'cc', authMode: 'subscription', hasSubscriptionAuth: true, extAuthBypass: 'grok' }, secEnv);
  const sid = 'ext:grok:sess-role-fallback';
  const runner = async (opts) => {
    if (opts.prompt.includes('Верни только один JSON-объект')) {
      return {
        text: JSON.stringify({
          version: 1,
          save: true,
          name: 'Маркетолог',
          area: 'контент и соцсети',
          tasks: ['Писать посты', 'Готовить контент-план'],
          rules: ['Без канцелярита'],
          delegate: ['Разработку передавать главному боту'],
        }),
        sessionId: sid,
        providerId: 'grok',
        isError: false,
      };
    }
    return { text: 'Записал, расскажи ещё.', sessionId: sid, providerId: 'grok', isError: false };
  };
  for (let i = 0; i < 8; i++) {
    const r = await runCodexBootstrap({ scope: '42:42:0', prompt: 'шаг ' + i, env: secEnv, runner });
    assert.equal(r.bootstrapComplete, false);
  }
  const handoff = await runCodexBootstrap({ scope: '42:42:0', prompt: 'теперь рабочая задача', env: secEnv, runner });
  assert.equal(handoff.bootstrapHandoff, true);
  assert.equal(handoff.bootstrapComplete, true);
  const savedRole = await readRole('sales', secEnv);
  assert.match(savedRole, /Имя: Маркетолог/);
  assert.match(savedRole, /Зона ответственности: контент и соцсети/);
  assert.match(savedRole, /Писать посты/);
  assert.match(savedRole, /Без канцелярита/);
  assert.equal(await fs.access(path.join(home, '.msb', 'bots', 'sales', ROLE_MARKER)).then(() => true, () => false), true);
});

test('already-configured secondary bot (custom ROLE.md or existing session) does not re-trigger role intro', async t => {
  const { secEnv } = await setupMultiBotEnv(t);
  await saveState({ engine: 'cc', authMode: 'subscription', hasSubscriptionAuth: true, extAuthBypass: 'cursor' }, secEnv);
  await fs.writeFile(roleFile('sales', secEnv), '# Роль бота\n\nИмя: Sales\nЗона ответственности: продажи\n');
  assert.equal(await needsCodexIntroduction((await loadState(secEnv)).state, '42:42:0', secEnv), false);

  // Even if ROLE.md is missing, an established conversation prevents re-triggering
  await fs.unlink(roleFile('sales', secEnv));
  await saveState({
    engine: 'cc',
    authMode: 'subscription',
    hasSubscriptionAuth: true,
    extAuthBypass: 'cursor',
    ccSessionId: 'ext:cursor:33333333-3333-3333-3333-333333333333',
  }, secEnv);
  assert.equal(await needsCodexIntroduction((await loadState(secEnv)).state, '42:42:0', secEnv), false);
});
