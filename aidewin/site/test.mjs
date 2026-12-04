import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { createSite } from './server.mjs';

test('pages come from the yaml and the cookie notice links the drafts', async () => {
  const { server } = createSite();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const home = await fetch(base + '/');
  const html = await home.text();
  assert.equal(home.status, 200);
  assert.match(html, /Бренд не запираем/);
  assert.match(html, /<s>Serveroid<\/s>/);
  assert.match(html, /NetAngels/);
  assert.match(html, /t\.me\/aide_assistantbot/);
  assert.match(html, /2\s500 ₽/);
  assert.match(html, /<a href="\/refund">Возврат<\/a>/);
  assert.match(html, /href="\/privacy"/);
  assert.match(html, /href="\/consent"/);
  const site = parse(readFileSync(path.join(import.meta.dirname, '..', 'content', 'site.yaml'), 'utf8'));
  assert.equal(typeof site.payments.live, 'boolean');
  if (site.dev_banner?.enabled) {
    assert.match(html, /class="dev-banner"/);
    assert.match(html, /не является офертой/);
  const checkout = await (await fetch(base + '/checkout')).text();
  assert.match(checkout, /name="subscription"/);
  assert.equal(checkout.includes('name="subscription" required'), false);
  assert.equal(checkout.includes('name="subscription" checked'), false);
  assert.match(checkout, /каждый месяц/);
  assert.match(checkout, /id="crm-bot" href="https:\/\/t\.me\/aide_assistantbot"/);
  const success = await (await fetch(base + '/success')).text();
  assert.match(success, /id="crm-bot" href="https:\/\/t\.me\/aide_assistantbot"/);
  const refund = await (await fetch(base + '/refund')).text();
  assert.match(refund, /id="refund-form"/);
  assert.match(refund, /Отменить подписку/);
  } else {
    assert.equal(html.includes('dev-banner'), false);
  }
  const offer = await (await fetch(base + '/offer')).text();
  assert.match(offer, /юридической силы не имеет/);
  assert.match(offer, /Публичная оферта/);
  if (site.dev_banner?.enabled) assert.match(offer, /class="dev-banner"/);
  assert.match(offer, /000000000000/);
  assert.equal(offer.includes('[ИНН]'), false);
  const consent = await (await fetch(base + '/consent')).text();
  assert.match(consent, /152-ФЗ/);
  const closed = once(server, 'close');
  server.close();
  await closed;
});

test('an order is posted to CRM and a card is refused', async () => {
  const seen = [];
  const crm = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seen.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') });
    res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({
      installationId: 'site_test', requestId: 7, status: 'awaiting_payment', paymentUrl: '', bank: 'off',
    }));
  });
  crm.listen(0, '127.0.0.1');
  await once(crm, 'listening');
  const { server } = createSite({ crmUrl: `http://127.0.0.1:${crm.address().port}`, crmToken: 'secret-token' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const card = await fetch(base + '/api/orders', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pan: '4111' }),
  });
  assert.equal(card.status, 400);
  const created = await fetch(base + '/api/orders', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'payment', tariffId: 'full', name: 'Анна', contact: 'a@b.c', offerAccepted: true, privacyAccepted: true, subscriptionAccepted: true }),
  });
  assert.equal(created.status, 201);
  assert.equal(seen[0].path, '/api/site/orders');
  assert.equal(seen[0].auth, 'Bearer secret-token');
  assert.equal(seen[0].body.tariffId, 'full');
  assert.equal(seen[0].body.subscriptionAccepted, true);
  server.close();
  crm.close();
  await Promise.all([once(server, 'close'), once(crm, 'close')]);
});
