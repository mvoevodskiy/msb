import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const client = readFileSync(new URL('./public/app.js', import.meta.url), 'utf8');

function openPage({ page, search = '', storage, result, extra = {} }) {
  const t = { unavailable: 'unavailable', paid: 'paid', paidInfo: 'confirmed', missing: 'missing', readyTitle: 'ready', readyInfo: 'open-once', readyOwned: 'owned', setupFailed: 'broken', error: 'error' };
  const state = { page, t, plan: 'start', currency: 'RUB', locale: 'en', preview: false };
  const output = {}, submit = {}, sync = {}, heading = {}, bot = { href: 'https://bot.example.test' };
  const form = { querySelector: selector => selector === 'button[type=submit]' ? submit : output };
  const elements = {
    '#flow': { textContent: JSON.stringify(state) },
    '#cookie': { querySelector: () => ({}) }, '.language-picker': {}, '#crm-bot': bot,
    'form': page === 'checkout' ? form : null, '#pay-sync': page === 'checkout' ? null : sync,
    'h1': heading, '.symbol': {},
    ...extra,
  };
  const calls = [], redirects = [];
  runInNewContext(client, {
    document: {
      querySelector: key => key === '#pay-form' ? (page === 'checkout' ? form : null) : elements[key],
      querySelectorAll: () => [],
      addEventListener() {},
    },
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

test('a ready order shows the one-time start link on the success and install pages', async () => {
  const startLink = 'https://t.me/aide_client_bot?start=abcdefghijklmnopqrstuvwxyz012345';
  for (const page of ['success', 'install']) {
    const open = { href: '' };
    const box = { hidden: true, querySelector: () => open };
    const view = openPage({
      page, search: '?id=site_example', storage: { getItem: () => null, setItem() {} },
      result: { status: 'ready', startLink, botLink: 'https://t.me/aide_client_bot' },
      extra: { '#bot-ready': box },
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(box.hidden, false);
    assert.equal(open.href, startLink);
    assert.equal(view.sync.textContent, 'open-once');
  }
  const owned = { href: '' };
  const ownedBox = { hidden: true, querySelector: () => owned };
  const done = openPage({ page: 'install', search: '?id=site_example', storage: { getItem: () => null, setItem() {} },
    result: { status: 'ready', startLink: '', botLink: 'https://t.me/aide_client_bot' }, extra: { '#bot-ready': ownedBox } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(owned.href, 'https://t.me/aide_client_bot');
  assert.equal(done.sync.textContent, 'owned');
  const evil = { href: '' };
  const evilBox = { hidden: true, querySelector: () => evil };
  openPage({ page: 'install', search: '?id=site_example', storage: { getItem: () => null, setItem() {} },
    result: { status: 'ready', startLink: 'javascript:alert(1)' }, extra: { '#bot-ready': evilBox } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(evilBox.hidden, true);
  assert.equal(evil.href, '');
  const failed = openPage({ page: 'install', search: '?id=site_example', storage: { getItem: () => null, setItem() {} }, result: { status: 'failed' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(failed.sync.textContent, 'broken');
});
