import test from 'node:test';
import assert from 'node:assert/strict';
import {isTurnSession} from './cursor.mjs';

test('ACP turn notifications require the active session identifier', () => {
  const turn = {sessionId: 'current'};
  assert.equal(isTurnSession(turn, 'current'), true);
  assert.equal(isTurnSession(turn, 'standby'), false);
  assert.equal(isTurnSession(turn, undefined), false);
  assert.equal(isTurnSession(null, 'current'), false);
});
