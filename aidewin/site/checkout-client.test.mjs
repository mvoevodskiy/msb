import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const client = readFileSync(new URL('./public/app.js', import.meta.url), 'utf8');

function openPage({ page, search = '', storage, result }) {
  const t = { unavailable: 'unavailable', paid: 'paid', paidInfo: 'confirmed', missing: 'missing' };
  const state = { page, t, plan: 'start', currency: 'RUB', locale: 'en', preview: false };
  const output = {}, submit = {}, sync = {}, heading = {}, bot = { href: 'https://bot.example.test' };
  const form = { querySelector: selector => selector === 'button[type=submit]' ? submit : output };
  const elements = {
    '#flow': { textContent: JSON.stringify(state) },
    '#cookie': { querySelector: () => ({}) }, '.language-picker': {}, '#crm-bot': bot,
    'form': page === 'checkout' ? form : null, '#pay-sync': page === 'checkout' ? null : sync,
    'h1': heading, '.symbol': {},
  };
  const calls = [], redirects = [];
  runInNewContext(client, {
    document: { querySelector: key => elements[key], querySelectorAll: () => [], addEventListener() {} },
    location: { pathname: '/' + page, search, assign: url => redirects.push(url), replace: url => redirects.push(url) },
    localStorage: { getItem: () => null }, sessionStorage: storage, URLSearchParams,
    FormData: class { get() { return 'fixture'; } has() { return true; } },
    fetch: async url => { calls.push(url); return { ok: true, json: async () => result }; },
  });
  return { form, sync, calls, redirects };
}

test('unavailable browser storage does not block checkout or a bank return with an order id', async () => {
  const denied = () => { throw new Error('Storage unavailable'); };
  const storage = { getItem: denied, setItem: denied };
  const paymentUrl = 'https://pay.example.test/order';
  const checkout = openPage({ page: 'checkout', storage, result: { installationId: 'site_example', paymentUrl } });
  await checkout.form.onsubmit({ preventDefault() {} });
  assert.deepEqual(checkout.calls, ['/api/orders']);
  assert.deepEqual(checkout.redirects, [paymentUrl]);

  for (const cache of [storage, { getItem: () => 'invalid JSON' }]) {
    const status = openPage({ page: 'success', search: '?id=site_example', storage: cache, result: { status: 'paid' } });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(status.calls, ['/api/orders/site_example/sync']);
    assert.equal(status.sync.textContent, 'confirmed');
  }
});
