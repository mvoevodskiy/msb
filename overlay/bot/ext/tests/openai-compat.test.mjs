import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  chatCompletionsEndpoint,
  normalizeOpenaiBaseUrl,
  openaiCompatConfigured,
  saveOpenaiCompatConfig,
  readOpenaiCompatConfig,
} from '../openai-compat.mjs';
import { runOpenaiTurn } from '../adapters/openai.mjs';
import { isProviderId, getProvider } from '../providers.mjs';
import { loadStore, setSelectedModel } from '../store.mjs';
import { writeEnvKey } from '../env.mjs';

async function tempEnv() {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'msb-openai-'));
  const env = { HOME: home, MSB_BOT_ID: 'default', MSB_RUNTIME_PROFILE: 'msb' };
  await fs.mkdir(path.join(home, '.msb', 'bots', 'default'), { recursive: true });
  return { home, env };
}

test('openai provider is registered', () => {
  assert.equal(isProviderId('openai'), true);
  const p = getProvider('openai');
  assert.equal(p.noCli, true);
  assert.equal(p.authViaWizard, true);
});

test('normalizeOpenaiBaseUrl strips chat/completions and trailing slash', () => {
  assert.equal(
    normalizeOpenaiBaseUrl('https://openrouter.ai/api/v1/'),
    'https://openrouter.ai/api/v1',
  );
  assert.equal(
    normalizeOpenaiBaseUrl('https://openrouter.ai/api/v1/chat/completions'),
    'https://openrouter.ai/api/v1',
  );
  assert.equal(
    chatCompletionsEndpoint('http://127.0.0.1:11434/v1'),
    'http://127.0.0.1:11434/v1/chat/completions',
  );
});

test('saveOpenaiCompatConfig writes key/url/model', async () => {
  const { home, env } = await tempEnv();
  await saveOpenaiCompatConfig({
    apiKey: 'sk-test-key-12345678',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'openai/gpt-4.1-mini',
  }, env, home);

  assert.equal(await openaiCompatConfigured(env, home), true);
  const cfg = await readOpenaiCompatConfig(env, home);
  assert.equal(cfg.apiKey, 'sk-test-key-12345678');
  assert.equal(cfg.baseUrl, 'https://openrouter.ai/api/v1');
  assert.equal(cfg.model, 'openai/gpt-4.1-mini');
  const store = await loadStore(env, home);
  assert.equal(store.models.openai, 'openai/gpt-4.1-mini');
});

test('runOpenaiTurn posts chat completions and keeps session', async () => {
  const { home, env } = await tempEnv();
  await saveOpenaiCompatConfig({
    apiKey: 'sk-test-key-12345678',
    baseUrl: 'https://example.test/v1',
    model: 'demo-model',
  }, env, home);

  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'привет от endpoint' } }],
          usage: { prompt_tokens: 10, completion_tokens: 4 },
        });
      },
    };
  };

  const first = await runOpenaiTurn({
    prompt: 'sys\n\n---\n\nпривет',
    parsed: {},
    env,
    home,
    userText: 'привет',
    fetchImpl,
  });
  assert.equal(first.ok, true);
  assert.equal(first.text, 'привет от endpoint');
  assert.equal(first.model, 'demo-model');
  assert.ok(first.nativeSessionId);
  assert.equal(calls[0].url, 'https://example.test/v1/chat/completions');
  assert.equal(calls[0].body.model, 'demo-model');
  assert.equal(calls[0].body.messages.at(-1).content, 'привет');

  const second = await runOpenaiTurn({
    prompt: 'ещё',
    parsed: { resume: `ext:openai:${first.nativeSessionId}` },
    env,
    home,
    userText: 'ещё',
    fetchImpl,
  });
  assert.equal(second.ok, true);
  assert.equal(second.nativeSessionId, first.nativeSessionId);
  const roles = calls[1].body.messages.map((m) => m.role);
  assert.ok(roles.includes('assistant'));
  assert.equal(calls[1].body.messages.at(-1).content, 'ещё');
});

test('runOpenaiTurn surfaces HTTP errors', async () => {
  const { home, env } = await tempEnv();
  await saveOpenaiCompatConfig({
    apiKey: 'sk-test-key-12345678',
    baseUrl: 'https://example.test/v1',
    model: 'demo-model',
  }, env, home);

  const result = await runOpenaiTurn({
    prompt: 'x',
    parsed: {},
    env,
    home,
    userText: 'x',
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      async text() {
        return JSON.stringify({ error: { message: 'invalid api key' } });
      },
    }),
  });
  assert.equal(result.ok, false);
  assert.match(result.text, /401/);
  assert.match(result.text, /invalid api key/);
});

test('OpenAI-compatible partial overrides cannot borrow a credential or endpoint from another layer', async t => {
  const { home, env: main } = await tempEnv();
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const extra = { ...main, MSB_BOT_ID: 'extra' };
  await writeEnvKey('ADMIN_ID', '42', main, home);
  await saveOpenaiCompatConfig({
    apiKey: 'default-secret-key', baseUrl: 'https://default.invalid/v1', model: 'demo',
  }, main, home);
  await writeEnvKey('OWNER_USER_ID', '42', extra, home);
  await setSelectedModel('openai', 'demo', extra, home);
  const inherited = await readOpenaiCompatConfig(extra, home);
  assert.deepEqual(inherited, { apiKey: 'default-secret-key', baseUrl: 'https://default.invalid/v1', model: 'demo' });

  await writeEnvKey('OPENAI_COMPAT_BASE_URL', 'https://extra.invalid/v1', extra, home);
  assert.equal(await openaiCompatConfigured(extra, home), false);
  assert.deepEqual(await readOpenaiCompatConfig(extra, home), { apiKey: '', baseUrl: 'https://extra.invalid/v1', model: 'demo' });
  const blocked = await runOpenaiTurn({
    prompt: 'fixture', parsed: {}, cwd: home, env: extra,
    fetchImpl: () => assert.fail('partial override must not reach HTTP transport'),
  });
  assert.equal(blocked.ok, false);

  await fs.writeFile(path.join(home, '.msb', 'bots', 'extra', '.env'), 'OWNER_USER_ID=42\nOPENAI_COMPAT_API_KEY=extra-secret-key\n');
  delete extra.OPENAI_COMPAT_BASE_URL;
  assert.equal(await openaiCompatConfigured(extra, home), false);
  assert.deepEqual(await readOpenaiCompatConfig(extra, home), { apiKey: 'extra-secret-key', baseUrl: '', model: 'demo' });

  await fs.appendFile(path.join(home, '.msb', 'bots', 'extra', '.env'), 'OPENAI_COMPAT_BASE_URL=https://extra.invalid/v1\n');
  assert.equal(await openaiCompatConfigured(extra, home), true);
  assert.deepEqual(await readOpenaiCompatConfig(extra, home), {
    apiKey: 'extra-secret-key', baseUrl: 'https://extra.invalid/v1', model: 'demo',
  });
});

test('topic pins model and refuses a noncanonical resume without contacting endpoint', async t => {
  const {home, env} = await tempEnv();
  t.after(() => fs.rm(home, {recursive:true, force:true}));
  await saveOpenaiCompatConfig({apiKey:'sk-fixture',baseUrl:'https://example.test/v1',model:'old'},env,home);
  await setSelectedModel('openai','other-model',env,home);
  const topicEnv = {...env, MSB_SEPARATE_TOPIC:'1', MSB_TOPIC_MODEL:'grok-fixture'};
  const calls=[];
  const fetchImpl=async (_url,init)=>{calls.push(JSON.parse(init.body));return {ok:true, status:200, text:async()=>JSON.stringify({choices:[{message:{content:'ok'}}]})};};
  const foreignEndpoint = {...topicEnv,MSB_TOPIC_ENDPOINT:'different-endpoint'};
  const refused=await runOpenaiTurn({parsed:{},env:foreignEndpoint,home,userText:'private data',fetchImpl});
  assert.equal(refused.ok,false); assert.match(refused.text,/Адрес подключения/);
  assert.equal(calls.length,0);
  const invalid=await runOpenaiTurn({parsed:{resume:'ext:openai:../invalid'},env:topicEnv,home,userText:'first',fetchImpl});
  assert.equal(invalid.ok,false); assert.equal(calls.length,0);
  const first=await runOpenaiTurn({parsed:{},env:topicEnv,home,userText:'first',fetchImpl});
  assert.match(first.nativeSessionId,/^[0-9a-f]{24}$/); assert.equal(calls[0].model,'grok-fixture');
  const second=await runOpenaiTurn({parsed:{resume:`ext:openai:${first.nativeSessionId}`},env:topicEnv,home,userText:'second',fetchImpl});
  assert.equal(second.nativeSessionId,first.nativeSessionId);
  assert.deepEqual(calls[1].messages.filter(m=>m.role!=='system').map(m=>m.content),['first','ok','second']);
  const summaryEnv = {...topicEnv, MSB_TOPIC_SUMMARY:'1'};
  assert.equal((await runOpenaiTurn({parsed:{},env:summaryEnv,home,userText:'summary',fetchImpl})).ok,false);
  const summary=await runOpenaiTurn({parsed:{resume:`ext:openai:${first.nativeSessionId}`},env:summaryEnv,home,userText:'summary',fetchImpl});
  assert.equal(summary.ok,true); assert.equal(summary.nativeSessionId,first.nativeSessionId);
  await runOpenaiTurn({parsed:{resume:`ext:openai:${first.nativeSessionId}`},env:topicEnv,home,userText:'third',fetchImpl});
  assert.deepEqual(calls.at(-1).messages.filter(m=>m.role!=='system').map(m=>m.content),['first','ok','second','ok','third']);
});
