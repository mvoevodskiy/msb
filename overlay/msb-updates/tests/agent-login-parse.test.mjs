import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { AGENT_AUTH } from '../src/pools/agent-auth.mjs';
import { parseLoginOutput, redactLoginOutput, stripAnsi } from '../src/pools/login-parse.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) => fs.readFileSync(path.join(here, 'fixtures', 'agent-login', name), 'utf8');

test('every agent has a loginFlow with a command and a url pattern', () => {
  for (const [agent, spec] of Object.entries(AGENT_AUTH)) {
    assert.ok(Array.isArray(spec.loginFlow?.command) && spec.loginFlow.command.length, agent);
    assert.ok(spec.loginFlow.urlRe instanceof RegExp, agent);
  }
  assert.equal(AGENT_AUTH.claude.loginFlow.needsInput, true);
  assert.equal(AGENT_AUTH.cursor.loginFlow.env.NO_OPEN_BROWSER, '1');
});

test('stripAnsi removes colours, OSC titles and carriage returns', () => {
  assert.equal(stripAnsi('\x1b[94mabc\x1b[0m\r\n'), 'abc\n');
  assert.equal(stripAnsi('\x1b]8;;https://x\x07link\x1b]8;;\x07'), 'link');
  assert.equal(stripAnsi('a\rb'), 'a\nb');
});

test('cursor: real pty output (cursor-agent 2026.12.14) gives the login link', () => {
  const got = parseLoginOutput('cursor', fixture('cursor-login.raw'));
  assert.equal(got.url, 'https://cursor.com/loginDeepControl?challenge=REDACTED_challenge_0123456789&uuid=00000000-0000-4000-8000-000000000000&mode=login&redirectTarget=cli&supportsSelectedTeamLogin=true');
  assert.equal(got.code, null);
  assert.equal(got.expiresInMin, null);
  assert.equal(got.needsInput, false);
  assert.equal(got.complete, true);
});

test('codex: real pty output (codex-cli 0.114.0) gives the device link, the code and 15 minutes', () => {
  const got = parseLoginOutput('codex', fixture('codex-device-auth.raw'));
  assert.equal(got.url, 'https://auth.openai.com/codex/device');
  assert.equal(got.code, 'ABCD-EFGHJ');
  assert.equal(got.expiresInMin, 15);
  assert.equal(got.complete, true);
});

test('codex: partial output is not complete until the code arrives', () => {
  const raw = fixture('codex-device-auth.raw');
  const cut = raw.slice(0, raw.indexOf('2. Enter'));
  const got = parseLoginOutput('codex', cut);
  assert.equal(got.url, 'https://auth.openai.com/codex/device');
  assert.equal(got.code, null);
  assert.equal(got.complete, false);
  assert.equal(parseLoginOutput('cursor', 'Starting login process...').complete, false);
});

test('claude and grok definitions parse synthetic output', () => {
  const claude = parseLoginOutput('claude', '\x1b[1mOpen this URL\x1b[0m\r\nhttps://claude.ai/oauth/authorize?code=true&client_id=x&state=y\r\nPaste code here if prompted > ');
  assert.equal(claude.url, 'https://claude.ai/oauth/authorize?code=true&client_id=x&state=y');
  assert.equal(claude.needsInput, true);
  const grok = parseLoginOutput('grok', 'Open https://accounts.x.ai/device and enter code WXYZ-1234');
  assert.equal(grok.url, 'https://accounts.x.ai/device');
  assert.equal(grok.code, 'WXYZ-1234');
});

test('redactLoginOutput drops link parameters and codes', () => {
  const cursor = redactLoginOutput('cursor', fixture('cursor-login.raw'));
  assert.equal(cursor.includes('REDACTED_challenge'), false);
  assert.match(cursor, /loginDeepControl\?…/);
  const codex = redactLoginOutput('codex', fixture('codex-device-auth.raw'));
  assert.equal(codex.includes('ABCD-EFGHJ'), false);
});

test('unknown agent is rejected', () => {
  assert.throws(() => parseLoginOutput('nope', ''), /bad_agent/);
});
