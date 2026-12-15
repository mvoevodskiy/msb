import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('every ssh call of the runner detects a dead path with keepalive', () => {
  const src = fs.readFileSync(new URL('../src/ssh/remote.mjs', import.meta.url), 'utf8');
  const connects = src.split("'ConnectTimeout=15'").length - 1;
  assert.ok(connects >= 1);
  assert.equal(src.split("'ServerAliveInterval=15'").length - 1, connects);
  assert.equal(src.split('ServerAliveCountMax=').length - 1, connects);
});
