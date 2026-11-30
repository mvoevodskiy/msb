import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runClaudeTurn } from '../src/agent/claude.mjs';

const fakeCli = `#!${process.execPath}
const net = require('node:net');
const emit = x => process.stdout.write(JSON.stringify(x) + '\\n');
process.stdin.resume();
process.stdin.on('end', () => {
  const provider = process.env.MSB_TURN_PROVIDER;
  emit({ type: 'system', subtype: 'provider', provider_id: provider });
  if (provider !== 'codex') {
    if (process.env.MSB_CODEX_STEER_FD) process.exit(9);
    emit({ type: 'result', subtype: 'success', session_id: 'claude-fixture', result: 'claude-ok', is_error: false });
    return;
  }
  if (process.env.MSB_CODEX_STEER_FD !== '3') process.exit(10);
  const socket = new net.Socket({ fd: 3, readable: true, writable: true });
  socket.setEncoding('utf8');
  socket.write(JSON.stringify({ type: 'ready', threadId: 'fixture-thread', turnId: 'fixture-turn' }) + '\\n');
  let buffer = '';
  socket.on('data', chunk => {
    buffer += chunk;
    const newline = buffer.indexOf('\\n');
    if (newline < 0) return;
    const msg = JSON.parse(buffer.slice(0, newline));
    if (msg.text !== 'correct now' || msg.threadId !== 'fixture-thread' || msg.turnId !== 'fixture-turn') process.exit(11);
    socket.write(JSON.stringify({ type: 'result', id: msg.id, status: 'accepted' }) + '\\n', () => {
      emit({ type: 'result', subtype: 'success', session_id: 'ext:codex:fixture-session', result: 'codex-ok', is_error: false });
      socket.end(() => process.exit(0));
    });
  });
});
`;

async function withFakeCli(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'msb-steer-envelope-'));
  const bin = path.join(root, 'bin'); await fs.mkdir(bin);
  await fs.writeFile(path.join(bin, 'claude'), fakeCli, { mode: 0o700 });
  const previous = process.env.PATH;
  process.env.PATH = [bin, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter);
  t.after(async () => { process.env.PATH = previous; await fs.rm(root, { recursive: true, force: true }); });
  return root;
}

test('Codex turn exposes a private bidirectional control pipe and retains the result', async t => {
  const cwd = await withFakeCli(t);
  let found;
  const ready = new Promise(resolve => { found = resolve; });
  const result = runClaudeTurn({ cwd, prompt: 'fixture', providerId: 'codex', onSteerReady: handle => {
    if (handle) found(handle);
  } });
  const handle = await ready;
  assert.deepEqual(await handle.steer('correct now'), { status: 'accepted' });
  const response = await result;
  assert.equal(response.text, 'codex-ok');
  assert.equal(response.providerId, 'codex');
  assert.equal(response.isError, false);
  assert.equal(handle.active, false);
});

test('Claude keeps the original stdio path and never exposes Codex steering', async t => {
  const cwd = await withFakeCli(t); const notices = [];
  const response = await runClaudeTurn({ cwd, prompt: 'fixture', providerId: 'claude', onSteerReady: value => notices.push(value) });
  assert.equal(response.text, 'claude-ok');
  assert.equal(response.providerId, 'claude');
  assert.deepEqual(notices, []);
});

test('topic flags and pinned model are passed only to the owned child', async t => {
  const root = await withFakeCli(t);
  const program = `#!${process.execPath}\nprocess.stdin.resume();process.stdin.on('end',()=>{const env=process.env;const emit=x=>console.log(JSON.stringify(x));emit({type:'system',subtype:'init',provider_id:'openai',apiKeySource:'ext',session_id:'ext:openai:0123456789abcdef01234567'});emit({type:'result',subtype:'success',session_id:'ext:openai:0123456789abcdef01234567',result:JSON.stringify({topic:env.MSB_SEPARATE_TOPIC||null,model:env.MSB_TOPIC_MODEL||null,summary:env.MSB_TOPIC_SUMMARY||null,legacy:env.MSB_CODEX_TOPIC_SESSION||null}),is_error:false});});\n`;
  await fs.writeFile(path.join(root,'bin','claude'),program,{mode:0o700});
  const oldTopic=process.env.MSB_SEPARATE_TOPIC, oldModel=process.env.MSB_TOPIC_MODEL, oldLegacy=process.env.MSB_CODEX_TOPIC_SESSION, oldSummary=process.env.MSB_TOPIC_SUMMARY;
  Object.assign(process.env,{MSB_SEPARATE_TOPIC:'1',MSB_TOPIC_MODEL:'inherited',MSB_CODEX_TOPIC_SESSION:'1',MSB_TOPIC_SUMMARY:'1'});
  t.after(()=>{for(const [key,value] of Object.entries({MSB_SEPARATE_TOPIC:oldTopic,MSB_TOPIC_MODEL:oldModel,MSB_CODEX_TOPIC_SESSION:oldLegacy,MSB_TOPIC_SUMMARY:oldSummary})) {if(value===undefined)delete process.env[key];else process.env[key]=value;}});
  const topic=await runClaudeTurn({cwd:root,prompt:'fixture',providerId:'openai',separateTopic:true,topicModel:'grok-fixture'});
  assert.equal(topic.providerId,'openai');
  assert.deepEqual(JSON.parse(topic.text),{topic:'1',model:'grok-fixture',summary:null,legacy:null});
  const summary=await runClaudeTurn({cwd:root,prompt:'fixture',providerId:'openai',separateTopic:true,topicSummary:true,sessionId:'ext:openai:0123456789abcdef01234567'});
  assert.deepEqual(JSON.parse(summary.text),{topic:'1',model:null,summary:'1',legacy:null});
  await assert.rejects(runClaudeTurn({cwd:root,prompt:'fixture',providerId:'openai',separateTopic:true,topicSummary:true}),/Invalid topic summary/);
  await assert.rejects(runClaudeTurn({cwd:root,prompt:'fixture',providerId:'openai',topicSummary:true,sessionId:'ext:openai:0123456789abcdef01234567'}),/Invalid topic summary/);
  const regular=await runClaudeTurn({cwd:root,prompt:'fixture',providerId:'openai'});
  assert.deepEqual(JSON.parse(regular.text),{topic:null,model:null,summary:null,legacy:null});
});
