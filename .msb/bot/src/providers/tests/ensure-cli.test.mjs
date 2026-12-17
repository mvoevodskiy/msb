import test from 'node:test';
import assert from 'node:assert/strict';
import { enrichPath, cliPresent } from '../ensure-cli.mjs';
import { extToolsBin } from '../paths.mjs';
import os from 'node:os';
import path from 'node:path';

test('enrichPath puts ext-tools and .local/bin first', () => {
  const home = '/tmp/fake-home-msb';
  const p = enrichPath({ PATH: '/usr/bin' }, home);
  const parts = p.split(path.delimiter);
  assert.equal(parts[0], extToolsBin(home));
  assert.ok(parts.includes(path.join(home, '.local', 'bin')));
  assert.ok(parts.includes(path.join(home, '.grok', 'bin')));
  assert.ok(parts.includes('/usr/bin'));
});

test('cliPresent claude always ok', () => {
  const r = cliPresent('claude', process.env);
  assert.equal(r.ok, true);
});

test('cliPresent unknown missing without install', () => {
  const r = cliPresent('cursor', { PATH: '/nonexistent/bin' });
  assert.equal(r.ok, false);
});

import fs from 'node:fs/promises';
import { resolveCursorBin, isGrokBinary } from '../ensure-cli.mjs';

test('resolveCursorBin and cliPresent ignore ~/.grok/bin/agent symlink to grok', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'msb-cursor-grok-collision-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));

  const grokBin = path.join(home, '.grok', 'bin');
  const localBin = path.join(home, '.local', 'bin');
  await fs.mkdir(grokBin, { recursive: true });
  await fs.mkdir(localBin, { recursive: true });

  const grokReal = path.join(grokBin, 'grok-linux-x86_64');
  await fs.writeFile(grokReal, '#!/bin/sh\necho "grok 1.0.112"\n', { mode: 0o700 });
  const grokAgent = path.join(grokBin, 'agent');
  await fs.symlink(grokReal, grokAgent);

  // Also test a symlink outside .grok pointing to a grok binary
  const externalBin = path.join(home, 'ext-bin');
  await fs.mkdir(externalBin, { recursive: true });
  const externalGrokAgent = path.join(externalBin, 'agent');
  await fs.symlink(grokReal, externalGrokAgent);

  assert.equal(isGrokBinary(grokAgent), true);
  assert.equal(isGrokBinary(externalGrokAgent), true);

  const envOnlyGrok = { HOME: home, PATH: `${grokBin}:${externalBin}:${localBin}` };
  assert.equal(resolveCursorBin(envOnlyGrok), null);
  assert.deepEqual(cliPresent('cursor', envOnlyGrok), { ok: false, bin: null });

  // Now install real Cursor CLI in ~/.local/bin/agent
  const cursorAgent = path.join(localBin, 'agent');
  await fs.writeFile(cursorAgent, '#!/bin/sh\necho "cursor agent"\n', { mode: 0o700 });

  assert.equal(isGrokBinary(cursorAgent), false);
  // Even with .grok/bin first in PATH, Cursor resolver must pick ~/.local/bin/agent
  assert.equal(resolveCursorBin(envOnlyGrok), cursorAgent);
  assert.deepEqual(cliPresent('cursor', envOnlyGrok), { ok: true, bin: cursorAgent });
});
