import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import { once } from 'node:events';
import { handleOwnerAlert } from '../src/api/owner-alert-http.mjs';
import { createOwnerAlert } from '../src/notify/owner.mjs';

test('owner alert: service token only, the message goes to the owner topic, the bot token stays inside', async (t) => {
  const sent = [];
  const alertOwner = createOwnerAlert({ token: 'BOT:SECRET', chatId: '-100', threadId: '503', fetchImpl: async (url, init) => { sent.push({ url, body: JSON.parse(init.body) }); return { ok: true }; } });
  const ctx = { config: { portalServiceToken: 'svc' }, alertOwner };
  const srv = http.createServer(async (req, res) => { if (!(await handleOwnerAlert(req, res, new URL(req.url, 'http://x'), ctx))) res.writeHead(404).end('{}'); });
  srv.listen(0, '127.0.0.1'); await once(srv, 'listening'); t.after(() => srv.close());
  const call = async (body, token = 'svc') => { const r = await fetch('http://127.0.0.1:' + srv.address().port + '/v1/admin/owner-alert', { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body) }); return [r.status, await r.json()]; };
  assert.equal((await call({ key: 'k', text: 't' }, 'bad'))[0], 401);
  assert.deepEqual(await call({ key: '', text: 't' }), [400, { error: 'bad_alert' }]);
  const [status, out] = await call({ key: 'e2e:run1', text: 'e2e прошёл' });
  assert.equal(status, 200);
  assert.deepEqual(out, { status: 'sent' });
  assert.equal(JSON.stringify(out).includes('SECRET'), false);
  assert.deepEqual(sent[0].body, { chat_id: '-100', text: 'e2e прошёл', message_thread_id: 503 });
  assert.deepEqual((await call({ key: 'e2e:run1', text: 'again' }))[1], { status: 'duplicate' });
});
