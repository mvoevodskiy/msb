import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { collectFiles, parseArgs, saveFiles } from '../bin/agent-auth.mjs';

test('cli flags parse, a missing value fails fast', () => {
  assert.deepEqual(parseArgs(['release', '--id', 'auth_x', '--force']), { command: 'release', flags: { id: 'auth_x', force: true } });
  assert.throws(() => parseArgs(['login', '--agent']), /нет значения/);
});

test('cli collects only credential files and keeps 0600 copies', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'msb-cli-'));
  fs.mkdirSync(path.join(home, '.grok'), { recursive: true });
  fs.writeFileSync(path.join(home, '.grok', 'auth.json'), JSON.stringify({ token: 'x' }));
  fs.writeFileSync(path.join(home, '.grok', 'sessions.json'), '{}');
  const files = collectFiles('grok', home);
  assert.deepEqual(files.map((file) => file.path), ['.grok/auth.json']);
  const out = path.join(home, 'out');
  saveFiles(out, files);
  assert.equal((fs.statSync(out).mode & 0o777).toString(8), '700');
  assert.equal((fs.statSync(path.join(out, '.grok', 'auth.json')).mode & 0o777).toString(8), '600');
  assert.throws(() => collectFiles('cursor', home), /auth_missing_main/);
});
