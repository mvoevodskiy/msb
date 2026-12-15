import assert from 'node:assert/strict';
import test from 'node:test';
import { telegramUnreachableIsWarning, testInstallationCheck } from '../src/ssh/telegram-gate.mjs';

function world(email) {
  const logs = [];
  const recs = { site_a: { id: 'site_a', warnings: [] } };
  const contacts = { get: async (id) => (id === 'site_a' ? { email } : null) };
  const intents = { appendLog: async (_id, text) => { logs.push(text); } };
  const clients = {
    getInstallation: async (id) => recs[id] || null,
    updateInstallation: async (id, patch) => Object.assign(recs[id], patch),
  };
  return { logs, recs, intents, clients, isTestInstallation: testInstallationCheck(contacts) };
}
const intent = { id: 'int_1', installation_id: 'site_a' };

test('telegram unreachable is a warning for an e2e installation: the install continues and the card says so', async () => {
  const w = world('mvoevodskiy+e2e-20261216t0000-abcd@mail.grokbot.com');
  assert.equal(await telegramUnreachableIsWarning({ intent, ...w }), true);
  assert.deepEqual(w.recs.site_a.warnings, ['telegram_unreachable']);
  assert.match(w.logs[0], /e2e: warning/);
  assert.equal(await telegramUnreachableIsWarning({ intent, ...w }), true);
  assert.deepEqual(w.recs.site_a.warnings, ['telegram_unreachable']);
});

test('a real client still stops on telegram unreachable', async () => {
  const w = world('anna@example.test');
  assert.equal(await telegramUnreachableIsWarning({ intent, ...w }), false);
  assert.deepEqual(w.recs.site_a.warnings, []);
  assert.equal(w.logs.length, 0);
  assert.equal(await telegramUnreachableIsWarning({ intent, intents: w.intents, clients: w.clients, isTestInstallation: null }), false);
  assert.equal(await telegramUnreachableIsWarning({ intent: { id: 'x' }, ...w }), false);
});

test('the e2e marker is the same strict address pattern as the purge', async () => {
  for (const email of ['e2e+run1@example.com', 'mvoevodskiy+e2e-x@mail.grokbot.com']) assert.equal(await testInstallationCheck({ get: async () => ({ email }) })('site_a'), true);
  for (const email of ['e2e@example.com', 'mvoevodskiy@mail.grokbot.com', '', 'x+e2e-1@mail.grokbot.com']) assert.equal(await testInstallationCheck({ get: async () => ({ email }) })('site_a'), false);
  assert.equal(await testInstallationCheck({ get: async () => { throw new Error('io'); } })('site_a'), false);
  assert.equal(await testInstallationCheck(null)('site_a'), false);
});
