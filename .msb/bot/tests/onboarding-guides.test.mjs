/** First-run copy follows the installed login routes; no credentials or CLI are invoked. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fixture } from './helpers/menu-fixture.mjs';
import { loadState, saveState } from '../src/state.mjs';
import { readEnvMap } from '../src/env/store.mjs';

async function clearAuth() {
  for (const key of ['CLAUDE_CODE_OAUTH_TOKEN', 'MSB_ANTHROPIC_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY']) delete process.env[key];
  await saveState({});
}

const buttons = options => options.reply_markup.inline_keyboard.flat();

test('first start offers distinct Claude and Codex instructions for the bundled providers', async t => {
  const f = await fixture(t);
  await clearAuth();
  await f.message('/start');
  assert.match(f.messages.at(-1), /Claude Code[\s\S]*Codex[\s\S]*Подключени/);
  const initialButtons = buttons(f.messageOptions.at(-1));
  assert.ok(initialButtons.some(b => b.callback_data === 'setup:subscription' && /Claude/.test(b.text)));
  assert.ok(initialButtons.some(b => b.callback_data === 'setup:help' && /Claude/.test(b.text)));
  assert.ok(initialButtons.some(b => b.callback_data === 'setup:help:codex' && /Codex/.test(b.text)));
  const before = (await loadState()).state;

  await f.callback('setup:help:codex');
  assert.match(f.edits.at(-1), /Codex[\s\S]*\/settings[\s\S]*Подключени[\s\S]*Вход[\s\S]*ChatGPT/);
  assert.match(f.edits.at(-1), /код/i);
  assert.match(f.edits.at(-1), /не.*(?:чат|Telegram)/i);
  assert.ok(buttons(f.editOptions.at(-1)).some(b => b.callback_data === 'setup:back'));
  await f.callback('setup:back');
  assert.match(f.edits.at(-1), /Claude Code[\s\S]*Codex/);
  await f.callback('setup:help');
  assert.match(f.edits.at(-1), /Claude[\s\S]*claude setup-token/);
  assert.ok(buttons(f.editOptions.at(-1)).some(b => b.callback_data === 'setup:subscription'),
    'the Claude guide keeps the direct token action');
  await f.callback('setup:subscription');
  assert.match(f.edits.at(-1), /токен Claude/);
  const promptKeyboard = f.editOptions.at(-1).reply_markup;
  assert.deepEqual(buttons(f.editOptions.at(-1)).map(button => button.callback_data), ['setup:back']);
  await f.callback('setup:back', 42, { replyMarkup: promptKeyboard });
  assert.match(f.edits.at(-1), /Сначала подключи AI/);
  await f.message('Проверка');
  assert.equal(f.deleted.includes(99), false, 'text after Back is not consumed as a Claude token');
  assert.deepEqual((await loadState()).state, before);
  const env = (await readEnvMap()).map;
  assert.equal(env.has('CLAUDE_CODE_OAUTH_TOKEN'), false);
  assert.equal(env.has('ANTHROPIC_API_KEY'), false);
  assert.equal(await fs.stat(path.join(f.home, '.codex/auth.json')).then(() => true, () => false), false);
  assert.equal(f.restartRequests.length, 0);
});

test('opening the Codex guide cancels a pending Claude token form', async t => {
  const f = await fixture(t);
  await clearAuth();
  await f.message('/start');
  await f.callback('setup:subscription');
  await f.callback('setup:help:codex');
  await f.message('Проверка');
  assert.match(f.messages.at(-1), /Сначала подключи AI/);
  assert.equal(f.deleted.includes(99), false, 'ordinary text is not consumed as a Claude token');
  assert.equal((await readEnvMap()).map.has('CLAUDE_CODE_OAUTH_TOKEN'), false);
});

test('a fresh bundled install offers the Codex guide before any provider is selected', async t => {
  const f = await fixture(t);
  await clearAuth();
  await fs.unlink(f.storeFile);
  await f.message('/start');
  assert.ok(buttons(f.messageOptions.at(-1)).some(b => b.callback_data === 'setup:help:codex'));
  await f.callback('setup:help:codex');
  assert.match(f.edits.at(-1), /Codex[\s\S]*ChatGPT/);
  await assert.rejects(fs.stat(f.storeFile), { code: 'ENOENT' });
});

test('Claude-only mode hides Codex setup and handles its saved callback without opening the guide', async t => {
  const f = await fixture(t);
  await clearAuth();
  process.env.JARVIS_CC_ONLY = '1';
  await f.message('/start');
  assert.doesNotMatch(f.messages.at(-1), /Codex/);
  assert.equal(buttons(f.messageOptions.at(-1)).some(b => b.callback_data === 'setup:help:codex'), false);
  await f.callback('setup:help:codex');
  assert.doesNotMatch(f.edits.at(-1), /Codex/);
});


test('first start lists all bundled providers with direct connect buttons and routes them to setup', async t => {
  const f = await fixture(t);
  await clearAuth();
  await f.message('/start');
  const text = f.messages.at(-1);
  assert.match(text, /Claude Code/);
  assert.match(text, /Codex/);
  assert.match(text, /Cursor/);
  assert.match(text, /Grok Build/);
  assert.match(text, /Qwen/);
  assert.match(text, /OpenAI-совместимый/);

  const initialButtons = buttons(f.messageOptions.at(-1));
  for (const cb of [
    'setup:subscription',
    'ext:auth:codex',
    'ext:conn:set:cursor',
    'ext:conn:set:grok',
    'ext:conn:set:qwen',
    'ext:conn:set:openai',
  ]) {
    assert.ok(initialButtons.some(b => b.callback_data === cb), `missing welcome button: ${cb}`);
  }

  // Clicking Qwen from the welcome screen opens its API key prompt directly.
  await f.callback('ext:conn:set:qwen');
  assert.match(f.edits.at(-1), /Qwen/i);
  // Clicking OpenAI-compatible opens its wizard directly.
  await f.callback('ext:conn:set:openai');
  assert.match(f.edits.at(-1), /OpenAI/i);
});
