// Production runAgentTurn over several turns: full context once, then deltas for agents whose
// native session keeps the prompt; fake child and isolated HOME, no network.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import cp from 'node:child_process';
import { isTurnRunner } from '../helpers/turn-runner-fixture.mjs';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { syncBuiltinESMExports } from 'node:module';
import { parseClaudeArgv } from '../../../../.msb/bot/src/providers/adapters/parse-args.mjs';
const [provider, scenario = 'plain'] = process.argv.slice(2);
const home = await fs.mkdtemp(path.join(os.tmpdir(), 'msb-context-delta-'));
for (const key of Object.keys(process.env)) delete process.env[key];
Object.assign(process.env, { HOME: home, MSB_BOT_ID: 'default', MSB_WORKSPACE_DIR: home,
  MSB_SESSION_DIR: path.join(home, 'sessions'), PATH: path.dirname(process.execPath), CLAUDE_CODE_OAUTH_TOKEN: 'fixture-only' });
const { fixtureClaudeVersion } = await import('../helpers/claude-version-fixture.mjs');
await fixtureClaudeVersion(home, '2.1.154');
const calls = [];
let nextSession = null;
cp.spawn = (command, argv, options) => {
  if (!isTurnRunner(command, argv) || options.env.HOME !== home) throw Error('Unexpected CLI');
  const args = argv.slice(1);
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
  child.kill = () => true;
  const parsed = parseClaudeArgv(args);
  const call = { resume: parsed.resume, prompt: '' };
  calls.push(call);
  child.stdin.on('data', value => { call.prompt += value; });
  child.stdin.on('finish', () => queueMicrotask(async () => {
    call.system = parsed.appendSystemPrompt || (parsed.appendSystemPromptFile ? await fs.readFile(parsed.appendSystemPromptFile, 'utf8') : '');
    const id = nextSession || parsed.resume || (provider === 'claude' ? 'claude-delta-fixture' : 'ext:' + provider + ':0199a213-81c0-7800-8aa1-bbab2a035a53');
    child.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: id, model: 'fixture', provider_id: provider }) + '\n');
    child.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', session_id: id, result: 'ok', is_error: false }) + '\n');
    child.stdout.end(); child.stderr.end(); child.emit('close', 0, null);
  }));
  return child;
};
syncBuiltinESMExports();
globalThis.fetch = () => { throw Error('External network forbidden'); };
try {
  const { saveState } = await import('../../src/state.mjs');
  const { runAgentTurn } = await import('../../src/agent/turn.mjs');
  await fs.writeFile(path.join(home, 'SOUL.md'), 'fixture-soul-text');
  await fs.writeFile(path.join(home, 'MEMORY.md'), 'fixture-memory-v1');
  await saveState({ engine: 'cc', ccModel: 'opus', ccEffort: 'high', permissionMode: 'auto',
    authMode: 'subscription', hasSubscriptionAuth: true, ...(provider === 'claude' ? {} : { extAuthBypass: provider }) });
  const out = [];
  out.push(await runAgentTurn({ prompt: 'first' }));
  out.push(await runAgentTurn({ prompt: 'second' }));
  await fs.writeFile(path.join(home, 'MEMORY.md'), 'fixture-memory-v2');
  out.push(await runAgentTurn({ prompt: 'third' }));
  if (scenario === 'new-session') {
    nextSession = 'ext:' + provider + ':0199a213-81c0-7800-8aa1-000000000099';
    out.push(await runAgentTurn({ prompt: 'fourth-lands-in-new-session' }));
    out.push(await runAgentTurn({ prompt: 'fifth' }));
  }
  console.log('CONTEXT_DELTA=' + JSON.stringify({ ok: out.every(o => o.ok), calls }));
} finally {
  await fs.rm(home, { recursive: true, force: true });
}
