import assert from 'node:assert/strict';
import test from 'node:test';
import { channelAllowed, channelsFor } from '../src/channels/policy.mjs';

test('a client bot gets VK and does not get Max', () => {
  assert.deepEqual(channelsFor('client'), ['telegram', 'vk']);
  assert.equal(channelAllowed('client', 'vk'), true);
  assert.equal(channelAllowed('client', 'max'), false);
  assert.deepEqual(channelsFor('portal'), ['telegram', 'max']);
  assert.equal(channelAllowed('portal', 'max'), true);
  assert.equal(channelAllowed('portal', 'vk'), false);
});
