/** Explicit model per agent, limited to what the agent can use now. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  chooseTurnModel, isModelUnavailableError, mapEffort, markModelUnavailable, modelNotice, parseModelList,
  readLastTurnModel, recordLastTurnModel, resolveTurnModel, unavailableModels, UNAVAILABLE_TTL_MS,
} from '../src/providers/model-select.mjs';
import { loadStore, normalizeFallbacks, setModelFallbacks, setSelectedModel } from '../src/providers/store.mjs';
import { toggleFallback } from '../src/providers/menu.mjs';

async function bot() {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'msb-model-'));
  return { home, env: { MSB_BOT_ID: 'default', HOME: home } };
}
const listing = ids => async () => ids;

test('unavailable-model errors are recognised, ordinary failures are not', () => {
  for (const text of ['Error: model claude-x is not available on your plan', 'Unknown model: foo', 'model_not_found',
    'You have hit your usage limit', 'insufficient quota', 'Модель недоступна']) assert.equal(isModelUnavailableError(text), true, text);
  for (const text of ['SyntaxError in file.js', 'permission denied', '']) assert.equal(isModelUnavailableError(text), false, text);
});

test('model listing parses "id - Label" lines and skips headers', () => {
  assert.deepEqual(parseModelList('Available models\n\nauto - Auto\ncomposer-2 - Composer 2\ngpt-5.6-sol-high  GPT\n'),
    ['auto', 'composer-2', 'gpt-5.6-sol-high']);
});

test('chain: preferred → fallbacks → family variant → any listed; Claude aliases never pass', () => {
  assert.equal(resolveTurnModel({ preferred: 'a', fallbacks: ['b'], available: ['a', 'b'] }).model, 'a');
  const fb = resolveTurnModel({ preferred: 'a', fallbacks: ['b'], available: ['a', 'b'], unavailable: ['a'] });
  assert.deepEqual([fb.model, fb.fellBack, fb.reason], ['b', true, 'unavailable']);
  assert.equal(resolveTurnModel({ preferred: 'x-high', available: ['x-low', 'y'], unavailable: ['x-high'] }).model, 'x-low');
  assert.equal(resolveTurnModel({ preferred: 'gone', available: ['auto', 'y'] }).model, 'y');
  assert.equal(resolveTurnModel({ preferred: 'opus', available: null }).model, null);
  assert.equal(resolveTurnModel({ preferred: 'a', available: null }).model, 'a', 'unknown listing filters nothing');
});

test('effort maps to a listed model variant only where the agent encodes it that way', () => {
  assert.equal(mapEffort('cursor', 'gpt-5.6-sol', 'high', ['gpt-5.6-sol', 'gpt-5.6-sol-high']).model, 'gpt-5.6-sol-high');
  assert.equal(mapEffort('cursor', 'gpt-5.6-sol', 'xhigh', ['gpt-5.6-sol']).model, 'gpt-5.6-sol');
  assert.equal(mapEffort('grok', 'grok-4.7', 'high', ['grok-4.7-high']).model, 'grok-4.7');
});

test('chooseTurnModel: the alias "opus" becomes an explicit available model, never the silent default', async () => {
  const { env, home } = await bot();
  const c = await chooseTurnModel({ providerId: 'cursor', explicit: 'opus', env, home, list: listing(['auto', 'composer-2']) });
  assert.equal(c.pass, 'auto', 'catalogue default when nothing is chosen');
  await setSelectedModel('cursor', 'composer-2', env, home);
  const chosen = await chooseTurnModel({ providerId: 'cursor', explicit: 'opus', env, home, now: Date.now() + 11 * 60_000,
    list: listing(['auto', 'composer-2']) });
  assert.equal(chosen.pass, 'composer-2');
  assert.equal(chosen.notice, '');
  assert.equal(await chooseTurnModel({ providerId: 'claude', explicit: 'opus', env, home }), null, 'Claude keeps its own catalogue');
});

test('chooseTurnModel: a topic-pinned model wins over everything', async () => {
  const { env, home } = await bot();
  await setSelectedModel('grok', 'grok-4', env, home);
  const c = await chooseTurnModel({ providerId: 'grok', pinned: 'grok-build', env, home, list: listing(['grok-4']) });
  assert.deepEqual([c.pass, c.pinned], ['grok-build', true]);
});

test('chooseTurnModel: unavailable model falls back along the configured order with a one-line notice', async () => {
  const { env, home } = await bot();
  await setSelectedModel('cursor', 'm1', env, home);
  await setModelFallbacks('cursor', ['m2', 'm3'], env, home);
  await markModelUnavailable('cursor', 'm1', 'limit', { env, home });
  const c = await chooseTurnModel({ providerId: 'cursor', env, home, list: listing(['m1', 'm2', 'm3']) });
  assert.equal(c.pass, 'm2');
  assert.match(c.notice, /m1.*недоступна.*m2/);
  assert.equal(c.notice.split('\n').length, 1);
  const again = await chooseTurnModel({ providerId: 'cursor', env, home, exclude: ['m2'], list: listing(['m1', 'm2', 'm3']) });
  assert.equal(again.pass, 'm3');
});

test('unavailable marks expire', async () => {
  const { env, home } = await bot();
  const now = Date.now();
  await markModelUnavailable('grok', 'g', 'x', { env, home, now });
  assert.deepEqual(await unavailableModels('grok', { env, home, now }), ['g']);
  assert.deepEqual(await unavailableModels('grok', { env, home, now: now + UNAVAILABLE_TTL_MS + 1 }), []);
});

test('codex keeps its own preference and receives an explicit id only on fallback', async () => {
  const { env, home } = await bot();
  await setSelectedModel('codex', 'c1', env, home);
  await setModelFallbacks('codex', ['c2'], env, home);
  const ok = await chooseTurnModel({ providerId: 'codex', env, home, list: listing(['c1', 'c2']) });
  assert.deepEqual([ok.model, ok.pass], ['c1', undefined]);
  const fb = await chooseTurnModel({ providerId: 'codex', env, home, exclude: ['c1'], list: listing(['c1', 'c2']) });
  assert.equal(fb.pass, 'c2');
  const none = await chooseTurnModel({ providerId: 'openai', explicit: 'sonnet', env, home });
  assert.deepEqual([none.pass, none.notice], [undefined, ''], 'endpoint default, no nagging notice');
});

test('last turn model is recorded per bot for /status', async () => {
  const { env, home } = await bot();
  await recordLastTurnModel('cursor', 'composer-2', { env, home, now: 5 });
  assert.deepEqual(await readLastTurnModel({ env, home }), { providerId: 'cursor', model: 'composer-2', at: 5 });
  await markModelUnavailable('cursor', 'x', '', { env, home });
  assert.equal((await readLastTurnModel({ env, home })).model, 'composer-2', 'other writes keep it');
});

test('fallback order: stored, normalised, toggled', async () => {
  const { env, home } = await bot();
  await setModelFallbacks('grok', ['a', 'a', ' b '], env, home);
  assert.deepEqual((await loadStore(env, home)).fallbacks, { grok: ['a', 'b'] });
  await setModelFallbacks('grok', [], env, home);
  assert.deepEqual((await loadStore(env, home)).fallbacks, {});
  assert.deepEqual(normalizeFallbacks({ nope: ['x'], grok: 'x' }), {});
  assert.deepEqual(toggleFallback(['a', 'b'], 'a'), ['b']);
  assert.deepEqual(toggleFallback(['b'], 'c'), ['b', 'c']);
  assert.equal(modelNotice({ fellBack: false }, 'X'), '');
});

test('a Claude-named id the agent lists is used as is, without a fallback notice', () => {
  const choice = resolveTurnModel({ preferred: 'claude-opus-5-5-xhigh', available: ['claude-opus-5-5-low', 'claude-opus-5-5-xhigh'] });
  assert.equal(choice.model, 'claude-opus-5-5-xhigh');
  assert.equal(choice.fellBack, false);
  assert.equal(modelNotice(choice, 'Cursor'), '');
  // A bare alias the agent does not list still gets replaced.
  assert.notEqual(resolveTurnModel({ preferred: 'opus', available: ['claude-opus-5-5-xhigh'] }).model, 'opus');
});
