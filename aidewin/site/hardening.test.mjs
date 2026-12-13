import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createSite } from './server.mjs';

async function world(t, bank, options = {}) {
  const seen = [];
  const crm = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    seen.push(req.url);
    res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({
      installationId: 'site_0123456789abcdef', requestId: 1, status: 'awaiting_payment', paymentUrl: 'https://pay.test/x', bank,
    }));
  });
  crm.listen(0, '127.0.0.1');
  await once(crm, 'listening');
  const { server, content } = createSite({ crmUrl: 'http://127.0.0.1:' + crm.address().port, crmToken: 't', ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => Promise.all([server, crm].map((s) => new Promise((resolve) => s.close(resolve)))));
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = (body) => fetch(base + '/api/orders', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { seen, post, content };
}

const order = { kind: 'payment', tariffId: 'full', name: 'A', contact: 'a@example.test', offerAccepted: true, privacyAccepted: true, subscriptionAccepted: true };

test('a company field is not mistaken for a card field', async (t) => {
  const w = await world(t, 'sandbox');
  assert.equal((await w.post({ ...order, company: 'ООО Ромашка' })).status, 201);
  assert.equal((await w.post({ ...order, card_number: 'x' })).status, 400);
});

test('orders from one address are limited', async (t) => {
  const w = await world(t, 'sandbox', { orderLimit: { max: 2 } });
  assert.equal((await w.post(order)).status, 201);
  assert.equal((await w.post(order)).status, 201);
  const third = await w.post(order);
  assert.equal(third.status, 429);
  assert.equal(w.seen.length, 2);
});

test('the bank mode must match payments.live in site.yaml', async (t) => {
  const w = await world(t, 'live');
  if (w.content.site?.payments?.live === true) {
    assert.equal((await w.post(order)).status, 201);
  } else {
    const refused = await w.post(order);
    assert.equal(refused.status, 503);
    assert.equal((await refused.json()).paymentUrl, undefined);
  }
});
