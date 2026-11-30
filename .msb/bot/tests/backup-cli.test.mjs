import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/backup/cli.mjs');

function runCli(args, env, stdin = null) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { env });
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout }));
    if (stdin != null) child.stdin.end(stdin);
    else child.stdin.end();
  });
}

test('backup cli reports local storage and does not print a secret', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'msb-backup-cli-'));
  await fs.mkdir(path.join(home, '.msb', 'backup'), { recursive: true });
  await fs.writeFile(path.join(home, '.msb', 'backup', 'config.json'), `${JSON.stringify({
    version: 1, destination: 'local', yandex: { token: 'super-secret-token-value' }, gdrive: {},
  })}\n`, { mode: 0o600 });
  const env = {
    ...process.env,
    HOME: home,
    MSB_BOT_ID: 'default',
    MSB_RUNTIME_PROFILE: 'msb',
  };
  try {
    const status = await runCli(['status'], env);
    assert.equal(status.code, 0);
    const body = JSON.parse(status.stdout);
    assert.equal(body.ok, true);
    assert.equal(body.destination, 'local');
    assert.equal(body.yandex, true);
    assert.equal(body.latest.workspace, null);
    assert.doesNotMatch(status.stdout, /super-secret-token-value/);
    const unknown = await runCli(['nope'], env);
    assert.equal(unknown.code, 2);
    assert.match(unknown.stdout, /Неизвестная команда/);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});
