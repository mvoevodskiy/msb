/** Post-turn verification and bounded auto-continue; configurable turn time limit. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { autoContinueSettings, continueAfterTurn, gitSnapshot, wasInterrupted, DEFAULT_AUTO_CONTINUE } from '../src/agent/post-turn.mjs';
import { turnTimeoutMs } from '../src/providers/turn-timeout.mjs';

const PROVIDER_WORDS = /claude|codex|cursor|grok|qwen|openai|gpt|gemini/i;
const failing = output => async () => ({ ok: false, output });

test('settings: default 2 continues, project verify command and override', () => {
  assert.equal(autoContinueSettings({}).max, DEFAULT_AUTO_CONTINUE);
  const s = autoContinueSettings({ autoContinueMax: 1, activeProject: 'p', projectSettings: { p: { verify: 'npm test', autoContinueMax: 3 } } });
  assert.deepEqual([s.max, s.verify], [3, 'npm test']);
});

test('interrupted turns are recognised; an owner stop is not', () => {
  assert.equal(wasInterrupted({ ok: false, text: 'RPC timeout' }), true);
  assert.equal(wasInterrupted({ ok: false, text: 'Cursor ACP turn failed' }), true);
  assert.equal(wasInterrupted({ ok: false, error: 'aborted', text: 'timeout' }), false);
  assert.equal(wasInterrupted({ ok: true, text: 'timeout' }), false);
});

test('a passing check adds one line and does not continue', async () => {
  let reruns = 0;
  const out = await continueAfterTurn({ out: { ok: true, text: 'done' }, cwd: '/x', settings: { max: 2, verify: 'check', budgetMs: 1e9 },
    verify: async () => ({ ok: true, output: '' }), rerun: async () => { reruns++; } });
  assert.equal(reruns, 0);
  assert.match(out.text, /Проверка проекта прошла/);
});

test('a failing check continues, then stops on the same failure (no progress) and says why', async () => {
  const prompts = [];
  const out = await continueAfterTurn({ out: { ok: true, text: 'done' }, cwd: '/x', settings: { max: 5, verify: 'check', budgetMs: 1e9 },
    verify: failing('E1'), rerun: async prompt => { prompts.push(prompt); return { ok: true, text: 'fixed?' }; } });
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /E1/);
  assert.match(out.text, /ничего не изменилось/);
  for (const p of prompts) assert.doesNotMatch(p, PROVIDER_WORDS);
});

test('the continue limit and the time budget stop the loop', async () => {
  let n = 0;
  const limited = await continueAfterTurn({ out: { ok: true, text: 'x' }, cwd: '/x', settings: { max: 2, verify: 'c', budgetMs: 1e9 },
    verify: async () => ({ ok: false, output: 'E' + (n++) }), rerun: async () => ({ ok: true, text: 'y' }) });
  assert.equal(limited.autoContinued, 2);
  assert.match(limited.text, /предел 2/);
  let clock = 0;
  const timed = await continueAfterTurn({ out: { ok: false, text: 'timeout' }, settings: { max: 5, budgetMs: 10 },
    now: () => (clock += 100), rerun: async () => ({ ok: false, text: 'timeout' }) });
  assert.match(timed.text, /бюджет времени/);
  const off = await continueAfterTurn({ out: { ok: false, text: 'timeout' }, settings: { max: 0, budgetMs: 1e9 }, rerun: async () => assert.fail() });
  assert.match(off.text, /предел 0/);
});

test('git: a snapshot before and a change summary after', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'msb-post-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: dir });
  git('init', '-q'); await fs.writeFile(path.join(dir, 'a.txt'), '1\n'); git('add', 'a.txt'); git('commit', '-qm', 'one');
  const before = await gitSnapshot(dir);
  await fs.writeFile(path.join(dir, 'a.txt'), '2\n');
  const out = await continueAfterTurn({ out: { ok: true, text: 'ok' }, cwd: dir, settings: { max: 2, verify: '', budgetMs: 1e9 }, before, rerun: async () => assert.fail() });
  assert.match(out.text, /Изменения: .*1 file changed/);
  assert.equal(await gitSnapshot(os.tmpdir()), null);
});

test('turn time limit is configurable and bounded', () => {
  assert.equal(turnTimeoutMs({}), 30 * 60_000);
  assert.equal(turnTimeoutMs({ MSB_TURN_TIMEOUT_MIN: '90' }), 90 * 60_000);
  assert.equal(turnTimeoutMs({ MSB_TURN_TIMEOUT_MIN: '1' }), 5 * 60_000);
  assert.equal(turnTimeoutMs({ MSB_TURN_TIMEOUT_MIN: '9999' }), 240 * 60_000);
});

test('an empty .git directory cannot turn Git diagnostics into a Telegram change summary', async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'empty-git-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  await fs.mkdir(path.join(root,'.git'));
  assert.equal(await gitSnapshot(root),null);
});
