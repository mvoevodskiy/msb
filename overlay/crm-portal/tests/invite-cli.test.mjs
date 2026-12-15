import test from 'node:test';
import assert from 'node:assert/strict';
import { main, parseArgs } from '../bin/invite.mjs';

function crm() {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const pathname = new URL(url).pathname;
    calls.push({ method: init.method, pathname, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
    if (pathname === '/api/auth/login') {
      return { ok: true, status: 200, headers: { get: () => 'sid=abc; Path=/' }, json: async () => ({ csrfToken: 'csrf1' }) };
    }
    if (pathname === '/api/portal/invites' && init.method === 'POST') {
      return { ok: true, status: 201, json: async () => ({ inviteId: 3, installationId: 'site_1', tariffId: 'max', reserved: true, expiresAt: 'X', url: 'https://aide.win/invite/T', path: '/invite/T' }) };
    }
    if (pathname === '/api/portal/invites') {
      return { ok: true, status: 200, json: async () => ({ invites: [{ id: 3, state: 'open', tariffId: 'max', reserved: false, note: '', installationId: 'site_1', expiresAt: 'X' }] }) };
    }
    return { ok: false, status: 404, json: async () => ({ error: 'нет' }) };
  };
  return { calls, env: { CRM_URL: 'https://crm.test/', CRM_EMAIL: 'a@b.test', CRM_PASSWORD: 'pw', fetchImpl } };
}

test('flags parse and a missing value fails fast', () => {
  assert.deepEqual(parseArgs(['new', '--tariff', 'max']), { command: 'new', flags: { tariff: 'max' } });
  assert.throws(() => parseArgs(['new', '--tariff']), /нет значения/);
  assert.throws(() => parseArgs(['new', 'max']), /лишний/);
});

test('new logs in with the CSRF token and prints the link, the password never reaches the output', async () => {
  const { calls, env } = crm();
  const lines = [];
  assert.equal(await main(['new', '--tariff', 'max', '--note', 'Иван', '--ref', 'r-x', '--days', '7'], env, (text) => lines.push(text)), 0);
  assert.equal(calls[0].headers.origin, 'https://crm.test');
  const create = calls.find((call) => call.pathname === '/api/portal/invites');
  assert.equal(create.headers['x-csrf-token'], 'csrf1');
  assert.equal(create.headers.cookie, 'sid=abc');
  assert.deepEqual(create.body, { tariffId: 'max', note: 'Иван', ref: 'r-x', days: 7 });
  assert.equal(lines.at(-1), 'https://aide.win/invite/T');
  assert.equal(lines.join('\n').includes('pw'), false);
});

test('list, missing environment and unknown commands', async () => {
  const { env } = crm();
  const lines = [];
  await main(['list'], env, (text) => lines.push(text));
  assert.match(lines[1], /^3\topen\tmax/);
  await assert.rejects(() => main(['list'], { CRM_URL: 'https://crm.test' }, () => {}), /CRM_PASSWORD/);
  await assert.rejects(() => main(['new'], env, () => {}), /--tariff/);
  await assert.rejects(() => main(['dance'], env, () => {}), /неизвестная/);
});

