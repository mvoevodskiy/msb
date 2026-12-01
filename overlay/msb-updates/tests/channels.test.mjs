import assert from 'node:assert/strict';
import test from 'node:test';
import { channelAllowed, channelsFor } from '../src/channels/policy.mjs';

test('a client bot gets VK and the portal stays on Telegram', () => {
  assert.deepEqual(channelsFor('client'), ['telegram', 'vk']);
  assert.equal(channelAllowed('client', 'vk'), true);
  assert.equal(channelAllowed('client', 'max'), false);
  assert.deepEqual(channelsFor('portal'), ['telegram']);
  assert.equal(channelAllowed('portal', 'max'), false);
  assert.equal(channelAllowed('portal', 'vk'), false);
});
