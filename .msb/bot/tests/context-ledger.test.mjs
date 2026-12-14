/** Context ledger: full context once per native session, then compact deltas. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildContextDelta, ledgerEntry, recordLedger, sectionHashes } from '../src/agent/context-ledger.mjs';
import { PROVIDERS } from '../src/providers/providers.mjs';
const fixture = fileURLToPath(new URL('./fixtures/context-delta.mjs', import.meta.url));
function probe(provider, scenario = 'plain') {
  const child = spawnSync(process.execPath, [fixture, provider, scenario], { encoding: 'utf8', timeout: 15000,
    env: { PATH: path.dirname(process.execPath), TMPDIR: os.tmpdir() } });
  assert.equal(child.status, 0, child.stderr);
  const line = child.stdout.split('\n').find(s => s.startsWith('CONTEXT_DELTA='));
  assert.ok(line, child.stdout);
  return JSON.parse(line.slice('CONTEXT_DELTA='.length));
}
// The shim folds the system prompt into the turn for these agents; the core argv carries it.
const system = call => call.system;

test('delta lists only changed sections, removed keys and re-read paths', () => {
  const before = sectionHashes([{ key: 'a', text: 'one' }, { key: 'b', text: 'two' }, { key: 'gone', text: 'x' }]);
  const delta = buildContextDelta({ sections: [{ key: 'a', text: 'one' }, { key: 'b', text: 'TWO-NEW' }], files: ['/w/MEMORY.md'],
    previous: before, now: Date.parse('2026-01-01T10:00:00Z'), timezone: 'UTC' });
  assert.deepEqual(delta.changed, ['b']);
  assert.ok(delta.text.includes('TWO-NEW'));
  assert.equal(delta.text.includes('\none'), false, 'unchanged section is not resent');
  assert.match(delta.text, /gone/);
  assert.match(delta.text, /"\/w\/MEMORY\.md"/);
  const same = buildContextDelta({ sections: [{ key: 'a', text: 'one' }], previous: sectionHashes([{ key: 'a', text: 'one' }]) });
  assert.match(same.text, /не менялся/);
});

test('ledger records and prunes per session id', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'msb-ledger-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await recordLedger(dir, 's1', { a: '1' });
  assert.deepEqual((await ledgerEntry(dir, 's1')).hashes, { a: '1' });
  assert.equal(await ledgerEntry(dir, 'missing'), null);
});

for (const provider of PROVIDERS.filter(p => p.sessionKeepsContext).map(p => p.id).filter(id => id !== 'qwen')) {
  test(provider + ': full context on the first turn, delta on resume, changed file resent', () => {
    const { ok, calls } = probe(provider);
    assert.equal(ok, true);
    assert.equal(calls.length, 3);
    assert.ok(system(calls[0]).includes('fixture-soul-text'));
    assert.equal(calls[1].resume, calls[0].resume ?? calls[1].resume);
    assert.match(system(calls[1]), /# Обновление контекста/);
    assert.equal(system(calls[1]).includes('fixture-soul-text'), false);
    assert.match(system(calls[1]), /не менялся/);
    assert.ok(system(calls[2]).includes('fixture-memory-v2'));
    assert.equal(system(calls[2]).includes('fixture-soul-text'), false);
  });
}

test('codex: a delta that landed in a new native session is followed by the full context', () => {
  const { calls } = probe('codex', 'new-session');
  assert.equal(calls.length, 5);
  assert.match(system(calls[3]), /# Обновление контекста/);
  assert.ok(system(calls[4]).includes('fixture-soul-text'), 'full context after an unexpected new session');
});

test('claude takes the system prompt anew on every call, so it always gets the full context', () => {
  const { calls } = probe('claude');
  for (const call of calls) assert.ok(system(call).includes('fixture-soul-text'));
});
