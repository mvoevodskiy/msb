import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createBus } from '../src/notify/bus.mjs';
import { createEmailTransport } from '../src/notify/email.mjs';
import { createTelegramTransport } from '../src/notify/telegram.mjs';
import { createContacts } from '../src/notify/contacts.mjs';
import { deliverRenewals, warnText } from '../src/notify/deliver.mjs';
import { bindStart } from '../src/notify/bind.mjs';

function dir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'msb-notify-'));
}

test('a failing transport does not stop the other and a sent event is not repeated', async () => {
  const root = dir();
  const seen = [];
  const bus = createBus({
    dataDir: root,
    transports: [
      { name: 'telegram', send: async () => { throw new Error('down'); } },
      { name: 'email', send: async (event) => { seen.push(event.id); return { status: 'sent' }; } },
    ],
  });
  const first = await bus.publish({ id: 'srv:warn:5', installationId: 'srv', text: 'через 5' });
  assert.equal(first.find((item) => item.transport === 'telegram').status, 'failed');
  assert.equal(first.find((item) => item.transport === 'email').status, 'sent');
  const second = await bus.publish({ id: 'srv:warn:5', installationId: 'srv', text: 'через 5' });
  assert.equal(second.find((item) => item.transport === 'email').status, 'duplicate');
  assert.deepEqual(seen, ['srv:warn:5']);
});

test('telegram sends only to a bound chat and email stays quiet without smtp', async () => {
  const root = dir();
  const contacts = createContacts(root);
  await contacts.save({ installation_id: 'srv', email: 'a@b.c' });
  const calls = [];
  const telegram = createTelegramTransport({
    token: '123:secret',
    contacts,
    fetchImpl: async (url, options) => {
      calls.push(JSON.parse(options.body));
      assert.equal(String(url).includes('secret'), true);
      return { ok: true };
    },
  });
  assert.equal((await telegram.send({ id: '1', installationId: 'srv', text: 'привет' })).status, 'skipped');
  await contacts.save({ installation_id: 'srv', telegram_chat_id: 42 });
  assert.equal((await telegram.send({ id: '1', installationId: 'srv', text: 'привет' })).status, 'sent');
  assert.equal(calls[0].chat_id, 42);
  const email = createEmailTransport({ smtpUrl: '' });
  assert.equal((await email.send({ id: '1', email: 'a@b.c', text: 'привет' })).status, 'unconfigured');
});

test('a start link binds the installation chat and a bare name does not', async () => {
  const root = dir();
  const contacts = createContacts(root);
  const bound = await bindStart(contacts, { message: { chat: { id: 42 }, text: '/start site_order' } });
  assert.equal(bound.bound, true);
  assert.equal((await contacts.get('site_order')).telegram_chat_id, 42);
  const plain = await bindStart(contacts, { message: { chat: { id: 7 }, text: '/start' } });
  assert.equal(plain.bound, false);
  assert.equal(await contacts.get('@name'), null);
});

test('a saved card warning names the charge and a one-time warning does not include a link', () => {
  assert.match(warnText({ mark: '5', rebill: true, amount: 2500 }), /спишем 2500/);
  const plain = warnText({ mark: '3', rebill: false, amount: 2500 });
  assert.match(plain, /за сутки/);
  assert.equal(plain.includes('http'), false);
});

test('renewal links for first card binding and one-time payment both reach the client', async () => {
  const sent = [];
  const bus = { publish: async event => sent.push(event) };
  const order = { installation_id: 'srv', paymentUrl: 'https://pay.example/link', orderId: 'o1' };
  await deliverRenewals([{ ...order, step: 'parent_init' }], bus);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, 'pay_link');
  assert.ok(sent[0].text.includes(order.paymentUrl));
  await deliverRenewals([{ ...order, step: 'pay_link', orderId: 'o2' }], bus);
  assert.equal(sent.length, 2);
  assert.notEqual(sent[0].id, sent[1].id);
});
