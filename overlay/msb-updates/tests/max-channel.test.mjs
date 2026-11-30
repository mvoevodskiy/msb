import assert from 'node:assert/strict';
import test from 'node:test';
import { maxCall, maxIncoming, maxSend, startMaxChannel } from '../src/channels/max.mjs';
import { createAccess } from '../src/portal/access.mjs';
import { createMemoryStore } from '../src/portal/memory-store.mjs';
import { createTicketService } from '../src/portal/ticket-service.mjs';
import { receiveSupportText } from '../src/portal/support-ingress.mjs';

function json(status, body) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
}

test('a Max message is taken once and the token stays out of the error', async () => {
  const token = 'max-secret-token';
  const calls = [];
  let channel;
  const fetchImpl = async (url, options = {}) => {
    calls.push({ href: String(url), method: options.method, body: options.body, auth: options.headers?.Authorization });
    const href = String(url);
    if (href.endsWith('/me')) return json(200, { user_id: 9, username: 'aide', name: 'Aide' });
    if (href.includes('/updates')) {
      return json(200, {
        marker: 3,
        updates: [
          { update_type: 'message_created', message: { sender: { user_id: 4, first_name: 'Анна', is_bot: false }, body: { text: '  помощь ' } } },
          { update_type: 'message_created', message: { sender: { user_id: 9, is_bot: true }, body: { text: 'своё' } } },
        ],
      });
    }
    return json(200, { message: { body: { mid: '1' } } });
  };
  const seen = [];
  channel = startMaxChannel({
    token,
    fetchImpl,
    onMessage: async (message) => {
      seen.push(message);
      channel.stop();
    },
  });
  const me = await channel.ready;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(me.userId, 9);
  assert.deepEqual(seen, [{ userId: 4, username: '', name: 'Анна', text: 'помощь' }]);
  assert.equal(calls.some((call) => String(call.auth).includes(token) && String(call.href).includes(token)), false);
  assert.equal(maxIncoming({ update_type: 'message_created', message: { sender: { user_id: 1, is_bot: false }, body: { text: '' } } }), null);

  await assert.rejects(
    () => maxCall({
      token,
      path: '/me',
      fetchImpl: async () => ({ ok: false, status: 401, text: async () => JSON.stringify({ message: token }) }),
    }),
    (err) => err.code === 'max_token_rejected' && err.message === 'max_token_rejected',
  );
});

test('a reply goes to the same Max user', async () => {
  const calls = [];
  await maxSend({
    token: 'max-secret-token',
    userId: 4,
    text: 'Обращение принято.',
    fetchImpl: async (url, options) => {
      calls.push({ href: String(url), body: options.body });
      return json(200, {});
    },
  });
  assert.match(calls[0].href, /user_id=4/);
  assert.equal(JSON.parse(calls[0].body).text, 'Обращение принято.');
});

test('a Max dialog does not join a Telegram ticket with the same number', async () => {
  const tickets = createTicketService(createMemoryStore());
  const access = createAccess({ policy: 'open', findGrant: async () => null });
  const clients = { listInstallations: async () => [] };
  const from = { id: 7, first_name: 'Анна' };
  const telegram = await receiveSupportText({ tickets, access, clients, from, text: 'из телеграма', source: 'bot' });
  const max = await receiveSupportText({ tickets, access, clients, from, text: 'из max', source: 'max' });
  assert.equal(telegram.created, true);
  assert.equal(max.created, true);
  assert.notEqual(max.ticket.id, telegram.ticket.id);
  assert.equal(max.ticket.channel, 'max');
  const more = await receiveSupportText({ tickets, access, clients, from, text: 'ещё', source: 'max' });
  assert.equal(more.created, false);
  assert.equal(more.ticket.id, max.ticket.id);
});
