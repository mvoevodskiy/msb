/**
 * All-provider acquaintance wizard & automatic transition after initial provider setup.
 * Covers welcome dialog, Settings -> Connections, background native login (Cursor/Grok),
 * already-configured workspace guard, and duplicate-greeting protection.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixture } from './helpers/menu-fixture.mjs';
import { loadState, saveState } from '../src/state.mjs';
import {
  BOOTSTRAP_GREETING,
  maybeStartIntroduction,
  needsCodexIntroduction,
  resetGreetedIntroductionScopes,
  runCodexBootstrap,
} from '../src/agent/codex-bootstrap.mjs';
import {
  runNativeLoginFlow,
  waitForActiveNativeLogin,
} from '../src/providers/integration/native-login.mjs';
import { cursorLoginGuide, grokLoginGuide } from '../src/providers/menu.mjs';

const shippedSeed = fileURLToPath(new URL('../../../bootstrap/workspace-seed/', import.meta.url));
const scope = '42:42:0';

async function prepareColdWorkspace(f) {
  resetGreetedIntroductionScopes();
  await fs.cp(shippedSeed, f.workspace, { recursive: true });
  await saveState({ engine: 'cc', chatId: 42, userId: 42 });
}

async function writeCursorNativeAuth(home) {
  const dir = path.join(home, '.config', 'cursor');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'auth.json'), JSON.stringify({ accessToken: 'fixture-cursor-token' }));
}

async function writeGrokNativeAuth(home) {
  const dir = path.join(home, '.grok');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'auth.json'), JSON.stringify({ 'https://auth.x.ai': { key: 'fixture-grok-token' } }));
}

test('background Cursor native login automatically starts acquaintance wizard on cold workspace', async t => {
  const f = await fixture(t);
  await prepareColdWorkspace(f);

  let releaseWait;
  const waitPromise = new Promise(resolve => { releaseWait = resolve; });
  let authed = false;

  const ok = await runNativeLoginFlow(f.bot, 42, 1, {
    providerId: 'cursor',
    title: 'Cursor',
    startLabel: '⏳ Starting Cursor…',
    ensureCli: false,
    force: true,
    requireCode: false,
    initialGuideDelayMs: 40,
    guidePollMs: 15,
    introContext: { userId: 42 },
    startLogin: () => ({
      ok: true,
      child: { kill() {} },
      extract: () => ({ url: 'https://cursor.com/login-intro-test' }),
    }),
    waitAuth: () => waitPromise,
    hasAuth: async () => authed,
    guide: cursorLoginGuide,
  });
  assert.equal(ok, true);
  assert.equal(f.messages.includes(BOOTSTRAP_GREETING), false, 'greeting waits until auth succeeds');

  await writeCursorNativeAuth(f.home);
  authed = true;
  releaseWait({ ok: true });
  const bgDone = waitForActiveNativeLogin(42, 'cursor');
  assert.equal(await bgDone, true);

  const state = (await loadState()).state;
  assert.equal(state.extAuthBypass, 'cursor');
  assert.equal(await needsCodexIntroduction(state, scope), true);
  assert.equal(
    f.messages.filter(m => m === BOOTSTRAP_GREETING).length,
    1,
    'acquaintance wizard greeting is sent automatically after background Cursor login',
  );

  // Calling maybeStartIntroduction a second time in the same scope does not duplicate the greeting.
  const again = await maybeStartIntroduction(f.bot, { chatId: 42, userId: 42 });
  assert.equal(again, false);
  assert.equal(f.messages.filter(m => m === BOOTSTRAP_GREETING).length, 1);
});

test('background Grok Build native login automatically starts acquaintance wizard on cold workspace', async t => {
  const f = await fixture(t);
  await prepareColdWorkspace(f);

  let releaseWait;
  const waitPromise = new Promise(resolve => { releaseWait = resolve; });
  let authed = false;

  const ok = await runNativeLoginFlow(f.bot, 42, 1, {
    providerId: 'grok',
    title: 'Grok Build',
    startLabel: '⏳ Starting Grok…',
    ensureCli: false,
    force: true,
    requireCode: true,
    initialGuideDelayMs: 40,
    guidePollMs: 15,
    introContext: { userId: 42 },
    startLogin: () => ({
      ok: true,
      child: { kill() {} },
      extract: () => ({ url: 'https://x.ai/cli/auth', code: 'GG11-HH22' }),
    }),
    waitAuth: () => waitPromise,
    hasAuth: async () => authed,
    guide: grokLoginGuide,
  });
  assert.equal(ok, true);

  await writeGrokNativeAuth(f.home);
  authed = true;
  releaseWait({ ok: true });
  assert.equal(await waitForActiveNativeLogin(42, 'grok'), true);

  assert.equal((await loadState()).state.extAuthBypass, 'grok');
  assert.equal(f.messages.filter(m => m === BOOTSTRAP_GREETING).length, 1);
});

test('connecting Cursor on an already-bootstrapped workspace does NOT restart acquaintance wizard', async t => {
  const f = await fixture(t);
  resetGreetedIntroductionScopes();
  await fs.writeFile(path.join(f.workspace, '.iia-bootstrapped'), 'done\n');
  await saveState({ engine: 'cc', chatId: 42, userId: 42 });

  let releaseWait;
  const waitPromise = new Promise(resolve => { releaseWait = resolve; });

  await runNativeLoginFlow(f.bot, 42, 1, {
    providerId: 'cursor',
    title: 'Cursor',
    startLabel: '⏳ Starting Cursor…',
    ensureCli: false,
    force: true,
    requireCode: false,
    initialGuideDelayMs: 40,
    guidePollMs: 15,
    introContext: { userId: 42 },
    startLogin: () => ({
      ok: true,
      child: { kill() {} },
      extract: () => ({ url: 'https://cursor.com/login-already-done' }),
    }),
    waitAuth: () => waitPromise,
    hasAuth: async () => true,
    guide: cursorLoginGuide,
  });
  await writeCursorNativeAuth(f.home);
  releaseWait({ ok: true });
  assert.equal(await waitForActiveNativeLogin(42, 'cursor'), true);

  assert.equal((await loadState()).state.extAuthBypass, 'cursor');
  assert.equal(f.messages.filter(m => m === BOOTSTRAP_GREETING).length, 0);
});

test('acquaintance wizard runs and completes on Cursor provider (saves summary and marker)', async t => {
  const f = await fixture(t);
  await prepareColdWorkspace(f);
  await saveState({ engine: 'cc', extAuthBypass: 'cursor', authMode: 'subscription', hasSubscriptionAuth: true, chatId: 42, userId: 42 });

  const cursorSession = 'ext:cursor:11111111-2222-3333-4444-555555555555';
  const calls = [];
  const runner = async (opts) => {
    calls.push(opts);
    if (calls.length === 1) {
      return { isError: false, providerId: 'cursor', sessionId: cursorSession, text: 'Приятно познакомиться! Чем занимаешься?' };
    }
    if (calls.length === 2) {
      await fs.writeFile(path.join(f.workspace, 'SOUL.md'), '# Личность\nВладелец: Михаил\n');
      return { isError: false, providerId: 'cursor', sessionId: cursorSession, text: 'Записал настройки, знакомство завершено!' };
    }
    return {
      isError: false,
      providerId: 'cursor',
      sessionId: cursorSession,
      text: JSON.stringify({ version: 1, save: true, user: ['Имя: Михаил'], memory: ['Предпочитает краткие ответы'] }),
    };
  };

  const turn1 = await runCodexBootstrap({ scope, prompt: 'Я Михаил', env: process.env, runner });
  assert.equal(turn1.ok, true);
  assert.equal(turn1.bootstrap, true);
  assert.equal(turn1.bootstrapComplete, false);
  assert.equal(calls[0].providerId, 'cursor');
  assert.match(calls[0].systemPrompt, /первую настройку с новым владельцем/);

  const turn2 = await runCodexBootstrap({ scope, prompt: 'Делаю автоматизацию, отвечай кратко', env: process.env, runner });
  assert.equal(turn2.ok, true);
  assert.equal(turn2.bootstrap, true);
  assert.equal(turn2.bootstrapComplete, true);
  assert.equal(calls.length, 3);
  assert.equal(calls[1].sessionId, cursorSession);
  assert.equal(calls[2].sessionId, cursorSession);

  await fs.access(path.join(f.workspace, '.iia-bootstrapped'));
  assert.match(await fs.readFile(path.join(f.workspace, 'USER.md'), 'utf8'), /Имя: Михаил/);
  assert.match(await fs.readFile(path.join(f.workspace, 'MEMORY.md'), 'utf8'), /Предпочитает краткие ответы/);

  const state = (await loadState()).state;
  assert.equal(state.codexBootstrap, undefined);
  assert.equal(state.ccSessionId, cursorSession);
  assert.deepEqual(state.codexServiceSetup, { scope });
});

test('Claude token setup on cold workspace schedules and delivers greeting after restart', async t => {
  const f = await fixture(t);
  await prepareColdWorkspace(f);
  await f.callback('setup:subscription');
  const token = 'sk-ant-oat01-fixture-only-' + 'c'.repeat(40);
  await f.message(token);

  const afterSave = (await loadState()).state;
  assert.equal(afterSave.claudeIntroPending, true);
  assert.equal(afterSave.pendingIntroAfterRestart?.chatId, 42);

  // Simulated restart calls bot.start(), which delivers the greeting once and clears the flag.
  await f.bot.start();
  assert.equal(f.messages.filter(m => m === BOOTSTRAP_GREETING).length, 1);
  assert.equal((await loadState()).state.pendingIntroAfterRestart, undefined);
});

test('Cursor completion retry journals the new request before handing off to the ordinary runner',async t=>{
  const {randomUUID}=await import('node:crypto');
  const {createIntroPendingJournal}=await import('../src/agent/intro-pending.mjs');
  const {introductionPendingCurrent}=await import('../src/agent/intro-pending-scope.mjs');
  const f=await fixture(t);
  await prepareColdWorkspace(f);
  const sessionId='ext:cursor:11111111-2222-3333-4444-555555555555';
  await saveState({engine:'cc',extAuthBypass:'cursor',chatId:42,userId:42,
    codexBootstrap:{[scope]:{workspace:f.workspace,profileDir:'provider:cursor',providerId:'cursor',
      sessionId,turns:8,finish:'fallback',summary:{version:1,save:false,user:[],memory:[]}}}});
  const pending={id:randomUUID(),chatId:42,userId:42,incomingMessageId:3,statusId:4,requireCodex:false};
  const result=await runCodexBootstrap({scope,pending,prompt:'first ordinary request',env:process.env,
    runner:async()=>assert.fail('unexpected model call')});
  assert.equal(result.pendingId,pending.id);
  const [saved]=await createIntroPendingJournal(process.env).list();
  assert.equal(saved.prompt,'first ordinary request');
  assert.equal(saved.providerId,'cursor');
  assert.equal(await introductionPendingCurrent(saved,(await loadState()).state,process.env),true);
});
