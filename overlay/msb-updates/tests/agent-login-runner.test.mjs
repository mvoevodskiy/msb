import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseLoginOutput } from '../src/pools/login-parse.mjs';
import {
  cleanEnv, loginSucceeded, readLoginFiles, scriptAvailable, startLoginRun, sweepLoginBase,
} from '../src/pools/login-runner.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(here, 'fixtures', 'agent-login', 'bin', 'fake-cli.mjs');
const base = () => fs.mkdtempSync(path.join(os.tmpdir(), 'msb-login-base-'));
const mode = (dir) => (fs.statSync(dir).mode & 0o777).toString(8);

test('script from util-linux is available for a pty', () => {
  assert.equal(scriptAvailable(), true);
});

test('clean env carries no portal secrets', () => {
  process.env.PORTAL_TEST_SECRET = 'x';
  const env = cleanEnv('/tmp/h', { NO_OPEN_BROWSER: '1' });
  delete process.env.PORTAL_TEST_SECRET;
  assert.equal(Object.hasOwn(env, 'PORTAL_TEST_SECRET'), false);
  assert.equal(env.HOME, '/tmp/h');
});

test('runs under a pty with a clean env and a 0700 HOME, succeeds with exit 0 and the credential file', async () => {
  const root = base();
  process.env.PORTAL_TEST_SECRET = 'leak';
  const run = await startLoginRun({ sessionId: 'login_env1', command: [FAKE], flowEnv: { FAKE_MODE: 'env' }, baseDir: root });
  delete process.env.PORTAL_TEST_SECRET;
  assert.equal(mode(run.home), '700');
  const exit = await run.exited;
  assert.equal(exit.code, 0);
  const line = run.output().split(/\r?\n/).find((l) => l.startsWith('{'));
  const info = JSON.parse(line);
  assert.equal(info.tty, true);
  assert.equal(info.home, run.home);
  assert.equal(fs.realpathSync(info.cwd), fs.realpathSync(run.home));
  assert.equal(info.env.includes('PORTAL_TEST_SECRET'), false);
  assert.equal(info.env.includes('NO_OPEN_BROWSER'), true);
  await run.cleanup();
  assert.equal(fs.existsSync(run.home), false);
});

test('cursor-like fake CLI: output parsed, files collected, success detected', async () => {
  const root = base();
  const run = await startLoginRun({ sessionId: 'login_cur1', command: [FAKE], flowEnv: { FAKE_MODE: 'cursor-ok' }, baseDir: root });
  const exit = await run.exited;
  assert.equal(await loginSucceeded('cursor', run.home, exit), true);
  const parsed = parseLoginOutput('cursor', run.output());
  assert.equal(parsed.url, 'https://cursor.com/loginDeepControl?challenge=abc&uuid=1');
  const files = await readLoginFiles('cursor', run.home);
  assert.deepEqual(files.map((f) => f.path), ['.config/cursor/auth.json', '.cursor/cli-config.json']);
  await run.cleanup();
});

test('codex-like fake CLI gives link, code and expiry', async () => {
  const run = await startLoginRun({ sessionId: 'login_cdx1', command: [FAKE], flowEnv: { FAKE_MODE: 'codex-ok' }, baseDir: base() });
  const exit = await run.exited;
  assert.equal(await loginSucceeded('codex', run.home, exit), true);
  const parsed = parseLoginOutput('codex', run.output());
  assert.deepEqual([parsed.url, parsed.code, parsed.expiresInMin], ['https://auth.openai.com/codex/device', 'WXYZ-12345', 15]);
  await run.cleanup();
});

test('exit 0 without the credential file, or non-zero exit, is not success', async () => {
  for (const [m, agent] of [['no-file', 'cursor'], ['fail', 'cursor']]) {
    const run = await startLoginRun({ sessionId: 'login_' + m.replace('-', ''), command: [FAKE], flowEnv: { FAKE_MODE: m }, baseDir: base() });
    const exit = await run.exited;
    assert.equal(await loginSucceeded(agent, run.home, exit), false, m);
    await run.cleanup();
  }
});

test('input written to the pty reaches the CLI', async () => {
  const run = await startLoginRun({ sessionId: 'login_inp1', command: [FAKE], flowEnv: { FAKE_MODE: 'input' }, baseDir: base() });
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(run.write('good-code\n'), true);
  const exit = await run.exited;
  assert.equal(await loginSucceeded('claude', run.home, exit), true);
  await run.cleanup();
});

test('hard timeout kills the CLI and its children and marks reason timeout', async () => {
  const root = base();
  const run = await startLoginRun({ sessionId: 'login_hang1', command: ['sh', '-c', `${JSON.stringify(FAKE)}; sleep 300`], flowEnv: { FAKE_MODE: 'hang' }, baseDir: root, timeoutMs: 700 });
  const exit = await run.exited;
  assert.equal(exit.reason, 'timeout');
  assert.equal(await loginSucceeded('cursor', run.home, exit), false);
  await run.cleanup();
  assert.equal(fs.existsSync(run.home), false);
});

test('cancel kills the CLI; sweep removes leftover HOMEs', async () => {
  const root = base();
  const run = await startLoginRun({ sessionId: 'login_cxl1', command: [FAKE], flowEnv: { FAKE_MODE: 'hang' }, baseDir: root });
  await new Promise((r) => setTimeout(r, 400));
  run.kill('cancelled');
  const exit = await run.exited;
  assert.equal(exit.reason, 'cancelled');
  await run.cleanup();
  fs.mkdirSync(path.join(root, 'login_old'));
  assert.equal(await sweepLoginBase(root), 1);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('missing CLI exits 127', async () => {
  const run = await startLoginRun({ sessionId: 'login_miss1', command: ['no-such-agent-cli-xyz'], baseDir: base() });
  const exit = await run.exited;
  assert.equal(exit.code, 127);
  await run.cleanup();
});
