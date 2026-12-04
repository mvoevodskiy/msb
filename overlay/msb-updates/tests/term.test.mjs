import assert from 'node:assert/strict';
import test from 'node:test';
import { billedMonths } from '../src/jobs/term.mjs';

test('a partial month rounds by half a month', () => {
  const start = new Date('2026-01-01T00:00:00.000Z');
  const day = 24 * 60 * 60 * 1000;
  assert.equal(billedMonths(start, new Date(start.getTime() + 14 * day)), 0);
  assert.equal(billedMonths(start, new Date(start.getTime() + 15 * day)), 1);
  assert.equal(billedMonths(start, new Date(start.getTime() + 30 * day)), 1);
  assert.equal(billedMonths(start, new Date(start.getTime() + 44 * day)), 1);
  assert.equal(billedMonths(start, new Date(start.getTime() + 45 * day)), 2);
});
