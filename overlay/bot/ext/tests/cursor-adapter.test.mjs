import test from 'node:test';
import assert from 'node:assert/strict';
import { isCursorSessionId, parseCursorJsonOutput } from '../adapters/cursor.mjs';

test('isCursorSessionId accepts UUID only', () => {
  assert.equal(isCursorSessionId('bf4fd6ef-0ad8-46c3-9486-5422d21d7ac2'), true);
  assert.equal(isCursorSessionId('failed'), false);
  assert.equal(isCursorSessionId('ext:cursor:failed'), false);
  assert.equal(isCursorSessionId('c1730000000'), false);
  assert.equal(isCursorSessionId(''), false);
});

test('parseCursorJsonOutput reads result + session_id', () => {
  const line = JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'PONG',
    session_id: '852bdc77-2954-4c84-bdf7-1d3b593a6050',
    usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3 },
  });
  const data = parseCursorJsonOutput(`warn\n${line}\n`);
  assert.equal(data.result, 'PONG');
  assert.equal(data.session_id, '852bdc77-2954-4c84-bdf7-1d3b593a6050');
});

test('parseCursorJsonOutput empty → null', () => {
  assert.equal(parseCursorJsonOutput(''), null);
  assert.equal(parseCursorJsonOutput('not-json'), null);
});

test('separate Cursor topic pins model, never changes provider store, and rejects unproven IDs', async t => {
  const fs = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const { setSelectedModel, setSession, loadStore } = await import('../store.mjs');
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'topic-cursor-'));
  t.after(() => fs.rm(home, {recursive:true, force:true}));
  const bin = path.join(home, 'bin'); await fs.mkdir(bin);
  const agent = path.join(bin, 'agent');
  await fs.writeFile(agent, `#!${process.execPath}\nconst fs=require('fs');fs.writeFileSync(process.env.TRACE,JSON.stringify(process.argv.slice(2)));if(process.env.FAIL==='1')process.exit(1);console.log(JSON.stringify({result:'ok',...(process.env.RETURN_ID?{session_id:process.env.RETURN_ID}:{})}));\n`, {mode:0o755});
  const id = '0199a213-81c0-7800-8aa1-bbab2a035a53';
  const env = { ...process.env, HOME: home, MSB_BOT_ID:'default', MSB_RUNTIME_PROFILE:'msb', PATH: `${bin}:/usr/bin:/bin`, CURSOR_API_KEY:'fixture', MSB_TURN_PROVIDER:'cursor', MSB_SEPARATE_TOPIC:'1', MSB_TOPIC_MODEL:'grok-fixture', TRACE:path.join(home,'trace') };
  await setSelectedModel('cursor','different-model',env,home); await setSession('cursor',id,env,home);
  const shim = fileURLToPath(new URL('../shim/run-turn.mjs', import.meta.url));
  const run = (extra, args=[]) => { try { return execFileSync(process.execPath,[shim,'-p',...args],{cwd:home,env:{...env,...extra},input:'fixture',encoding:'utf8'}); } catch(e) { return e.stdout; } };
  let out = run({RETURN_ID:id});
  assert.match(out, new RegExp(`ext:cursor:${id}`));
  let argv = JSON.parse(await fs.readFile(env.TRACE,'utf8'));
  assert.equal(argv[argv.indexOf('--model')+1], 'grok-fixture'); assert.ok(!argv.includes('--resume'));
  assert.equal((await loadStore(env,home)).sessions.cursor,id);
  out = run({RETURN_ID:'0299a213-81c0-7800-8aa1-bbab2a035a53'},['--resume',`ext:cursor:${id}`]);
  assert.match(out,/другую сессию/); assert.equal((await loadStore(env,home)).sessions.cursor,id);
  out = run({FAIL:'1'}); assert.match(out,/завершился/); assert.equal((await loadStore(env,home)).sessions.cursor,id);
  out = run({RETURN_ID:id, MSB_TOPIC_SUMMARY:'1'},['--resume',`ext:cursor:${id}`]);
  assert.match(out, new RegExp(`ext:cursor:${id}`));
  argv = JSON.parse(await fs.readFile(env.TRACE,'utf8'));
  assert.ok(argv.includes('--mode=ask')); assert.ok(!argv.includes('--force')); assert.ok(!argv.includes('--sandbox'));
  assert.equal(argv[argv.indexOf('--resume')+1],id);
  assert.equal((await loadStore(env,home)).sessions.cursor,id);
  out = run({RETURN_ID:''}); assert.match(out,/ext:cursor:norestart-/);
  argv = JSON.parse(await fs.readFile(env.TRACE,'utf8')); assert.ok(!argv.includes('create-chat'));
});
