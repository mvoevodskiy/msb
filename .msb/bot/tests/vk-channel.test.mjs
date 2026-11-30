import assert from 'node:assert/strict';
import test from 'node:test';
import { startVkChannel, vkCall, vkIncoming, vkSend } from '../src/channels/vk.mjs';

function fakeFetch(routes) {
  const calls = [];
  return {
    calls,
    fetch: async (url, options = {}) => {
      const body = options.body ? Object.fromEntries(options.body.entries()) : {};
      calls.push({ url: String(url), body });
      const method = String(url).includes('method/') ? String(url).split('method/')[1] : 'poll';
      const payload = routes[method] || routes.poll;
      if (payload instanceof Error) throw payload;
      return { ok: true, json: async () => payload };
    },
  };
}

test('a community message is accepted once and the token stays out of the error', async () => {
  const token = 'vk-secret-token';
  const api = fakeFetch({
    'groups.getById': { response: { groups: [{ id: 243834948, name: 'Aide' }] } },
    'messages.getLongPollServer': { response: { server: 'lp.vk.com/wh1', key: 'poll-secret', ts: '4' } },
    poll: {
      ts: '5',
      updates: [
        { type: 'message_new', object: { message: { peer_id: 50, from_id: 7, text: '  привет ', out: 0, conversation_message_id: 3 } } },
        { type: 'message_new', object: { message: { peer_id: 50, from_id: -1, text: 'своё', out: 1 } } },
        { type: 'message_reply', object: {} },
      ],
    },
  });
  const seen = [];
  const channel = startVkChannel({
    token,
    fetchImpl: api.fetch,
    wait: 0,
    onMessage: async (message) => {
      seen.push(message);
      channel.stop();
    },
  });
  const community = await channel.done;
  assert.equal(community.id, 243834948);
  assert.deepEqual(seen, [{ peerId: 50, fromId: 7, text: 'привет', conversationMessageId: 3, groupId: 243834948 }]);
  assert.equal(api.calls.filter((call) => call.url.includes('a_check')).length, 1);

  const leaked = fakeFetch({});
  leaked.fetch = async () => ({
    ok: true,
    json: async () => ({ error: { error_code: 5, error_msg: `bad ${token}` } }),
  });
  await assert.rejects(
    () => vkCall({ token, method: 'groups.getById', fetchImpl: leaked.fetch }),
    (err) => err.code === 'vk_token_rejected' && err.message === 'vk_token_rejected' && !err.message.includes(token),
  );
});

test('a lost poll session asks for a new server, and a reply names the peer', async () => {
  const api = fakeFetch({
    'messages.send': { response: 91 },
  });
  const sent = await vkSend({
    token: 'vk-secret-token',
    peerId: 50,
    text: 'готово',
    randomId: 11,
    fetchImpl: api.fetch,
  });
  assert.equal(sent, 91);
  assert.equal(api.calls[0].body.peer_id, '50');
  assert.equal(api.calls[0].body.message, 'готово');
  assert.equal(api.calls[0].body.random_id, '11');
  assert.equal(vkIncoming({ type: 'message_new', object: { message: { peer_id: 1, text: '' } } }), null);

  let polls = 0;
  let servers = 0;
  let channel;
  const fetchImpl = async (url) => {
    const address = String(url);
    if (address.endsWith('groups.getById')) return { ok: true, json: async () => ({ response: { groups: [{ id: 5, name: 'Aide' }] } }) };
    if (address.endsWith('messages.getLongPollServer')) {
      servers += 1;
      return { ok: true, json: async () => ({ response: { server: 'lp.vk.com/wh1', key: 'k', ts: '1' } }) };
    }
    polls += 1;
    if (polls === 1) return { ok: true, json: async () => ({ failed: 2 }) };
    return { ok: true, json: async () => ({ ts: '2', updates: [{ type: 'message_new', object: { message: { peer_id: 9, from_id: 4, text: 'ещё' } } }] }) };
  };
  channel = startVkChannel({
    token: 't',
    fetchImpl,
    wait: 0,
    onMessage() { channel.stop(); },
  });
  await channel.done;
  assert.equal(polls, 2);
  assert.equal(servers, 2);
});
