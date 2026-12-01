import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readOwnerServiceDefaults, sameServiceOwner } from '../shared/service-env.mjs';
import { resolveSttConfig, transcribeVoice } from '../src/media/stt.mjs';
import { envServiceMetadata, ENV_SERVICE_KEYS } from '../src/env/services.mjs';
import { envScreen } from '../src/telegram/screens/settings.mjs';
import { pollAllSources } from '../src/monitor/poll.mjs';
import { defaultConfig, saveMonitorConfig } from '../src/monitor/config.mjs';

async function box(t, id = 'second') {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'msb-services-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const root = path.join(home, '.msb');
  const primary = path.join(root, 'bots/default/.env');
  const local = path.join(root, 'bots', id, '.env');
  await fs.mkdir(path.dirname(primary), { recursive: true });
  await fs.mkdir(path.dirname(local), { recursive: true });
  const env = { HOME: home, MSB_BOT_ID: id, OWNER_USER_ID: '42' };
  const setPrimary = text => fs.writeFile(primary, 'ADMIN_ID=42\n' + text);
  const setLocal = text => fs.writeFile(local, 'OWNER_USER_ID=42\n' + text);
  await setLocal('');
  return { home, root, primary, local, env, setPrimary, setLocal };
}

test('a newly provisioned sibling transcribes with its owner’s current Deepgram key', async t => {
  const f = await box(t); const audio = Buffer.from('synthetic audio');
  await fs.writeFile(path.join(f.root, '.env'), 'DEEPGRAM_API_KEY=\n');
  for (const key of ['fixture-one', 'fixture-rotated']) {
    await f.setPrimary('DEEPGRAM_API_KEY="' + key + '"\nSTT_LANGUAGE=de\n');
    const transcript = await transcribeVoice(audio, { env: f.env, fetchImpl: async (url, options) => {
      assert.equal(new URL(url).hostname, 'api.deepgram.com');
      assert.equal(new URL(url).searchParams.get('language'), 'de');
      assert.equal(options.headers.Authorization, 'Token ' + key);
      assert.deepEqual(Buffer.from(options.body), audio);
      return Response.json({ results: { channels: [{ alternatives: [{ transcript: 'Контроль' }] }] } });
    } });
    assert.equal(transcript, 'Контроль');
    assert.equal(await fs.readFile(f.local, 'utf8'), 'OWNER_USER_ID=42\n');
    assert.equal(f.env.DEEPGRAM_API_KEY, undefined);
  }
  await f.setLocal('DEEPGRAM_API_KEY=local-override\nSTT_LANGUAGE=ru\n');
  assert.equal((await resolveSttConfig(f.env)).apiKey, 'local-override');
  await f.setLocal('DEEPGRAM_API_KEY=\n');
  await assert.rejects(resolveSttConfig(f.env), { code: 'STT_NOT_CONFIGURED' });
});

test('default integrations require the same configured owner and local service groups take precedence', async t => {
  const f = await box(t);
  await f.setPrimary('SUPABASE_URL=https://project.invalid\nSUPABASE_SERVICE_KEY=db-synthetic\n' +
    'GITHUB_TOKEN_FINE=git-scoped\nGITFLIC_TOKEN=git-synthetic\nX_BEARER_TOKEN=x-synthetic\nSERPER_API_KEY=search-synthetic\n' +
    'BOT_TOKEN=primary-identity\nSYNC_KEY=system-control\nPULT_PASSWORD=pult-secret\nSTT_COMMAND=primary-command\nUNRELATED=value\n');
  await f.setLocal('SUPABASE_URL=https://other.invalid\n');
  await fs.writeFile(path.join(f.root, '.env'), 'BRAVE_API_KEY=root-search\n');
  assert.deepEqual(await readOwnerServiceDefaults({...f.env, TWITTER_BEARER_TOKEN:'own-twitter'}), {
    GITHUB_TOKEN_FINE:'git-scoped', GITHUB_TOKEN:'git-scoped', GITFLIC_TOKEN:'git-synthetic', SERPER_API_KEY:'search-synthetic', BRAVE_API_KEY:'root-search',
  });
  for (const id of ['7', '', 'invalid']) {
    await fs.writeFile(f.local, id ? 'OWNER_USER_ID='+id+'\n' : '');
    assert.deepEqual(await readOwnerServiceDefaults({...f.env, OWNER_USER_ID:id}), {});
  }
  await f.setLocal('');
  assert.deepEqual(await readOwnerServiceDefaults({...f.env, ADMIN_ID:'7'}), {});
  assert.equal(sameServiceOwner({},new Map(),new Map()),false);
});

test('an executable STT override does not receive the primary bot’s key or command', async t => {
  const f = await box(t);
  await f.setPrimary('DEEPGRAM_API_KEY=primary-synthetic\nSTT_COMMAND=/primary/command\n');
  assert.equal((await resolveSttConfig(f.env)).provider,'deepgram');
  await f.setLocal('STT_COMMAND=/local/command\n');
  const stt = await resolveSttConfig(f.env);
  assert.equal(stt.command,'/local/command');
  assert.equal(stt.apiKey,'');
});

test('owner service names are visible without credential previews or shared delete controls', async t => {
  const f=await box(t);
  const lines=[...ENV_SERVICE_KEYS].map(k=>k+'=fixture-private-'+k+'-secret');
  await f.setPrimary(lines.join('\n')+'\n');
  const metadata=await envServiceMetadata(f.env);
  assert.ok(metadata.every(row=>row.status==='configured'));
  const view=await envScreen(f.env);
  assert.match(view.text,/DEEPGRAM_API_KEY/);
  assert.doesNotMatch(view.text,/fixture-private|…ret/);
  assert.equal(view.keyboard.inline_keyboard.flat().some(b=>b.callback_data==='settings:env:delete:DEEPGRAM_API_KEY'),false);
});

test('X monitoring uses the inherited bearer at the actual fixed API endpoint', async t => {
  const f=await box(t);
  await f.setPrimary('TWITTER_BEARER_TOKEN=owner-twitter\n');
  const cfg=defaultConfig();cfg.twitter.enabled=true;cfg.twitter.accounts=[{username:'example',enabled:true}];
  await saveMonitorConfig(cfg,f.env);
  const calls=[];
  t.mock.method(globalThis,'fetch',async (url,opts)=>{
    calls.push([new URL(url).hostname,opts.headers.Authorization ?? opts.headers.authorization]);
    return Response.json(String(url).includes('/users/by/username/') ? {data:{id:'123'}} :
      {data:[{id:'456',text:'fixture post',created_at:new Date().toISOString()}]});
  });
  const result = await pollAllSources(f.env,{log() {}});
  assert.deepEqual(result.errors,[]);
  assert.equal(result.added,1);
  assert.ok(calls.length>0);
  assert.ok(calls.every(([host,key])=>['api.x.com','api.twitter.com'].includes(host)&&key==='Bearer owner-twitter'));
});

test('selecting a stock MCP reuses the owner credential and rotates it without writing it to the child', async t => {
  const { enableInheritedMcpTemplate, configuredMcpTemplates } = await import('../src/mcp/managed.mjs');
  const { prepareMcpLaunch } = await import('../src/mcp/launch.mjs');
  const { loadState, saveState } = await import('../src/state.mjs');
  const f = await box(t);
  await f.setPrimary('SUPADATA_API_KEY=sd_first_secret\n');
  const { state } = await loadState(f.env);
  state.engine='cc';state.extAuthBypass='codex';
  await saveState(state,f.env);
  const existing = { entries:[], scope:'test' };
  assert.equal(await enableInheritedMcpTemplate({ name:'supadata',provider:'codex',state,
    readProvider:async()=>existing,env:f.env }),true);
  const { state: saved }=await loadState(f.env);
  assert.deepEqual(configuredMcpTemplates(saved,'codex').map(t=>t.key),['SUPADATA_API_KEY']);
  await f.setPrimary('SUPADATA_API_KEY=sd_new_secret\n');
  const launch=await prepareMcpLaunch(saved,'codex',f.env,f.home);
  assert.equal(launch?.env?.MSB_MCP_SUPADATA_TOKEN,'sd_new_secret');
  assert.equal((await fs.readFile(f.local,'utf8')).includes('SUPADATA'),false);
  assert.doesNotMatch(JSON.stringify(saved),/sd_first_secret|sd_new_secret/);
  await launch?.close?.();
});

test('a foreground tool child receives shared services, an isolated child does not', async t => {
  const f=await box(t);
  await f.setPrimary('SERPER_API_KEY=tool-private-synthetic\n');
  const cli=path.join(f.home,'claude');
  await fs.writeFile(cli,'#!'+process.execPath+'\n'+
    "process.stdin.resume();process.stdin.once('data',()=>{console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,result:process.env.SERPER_API_KEY==='tool-private-synthetic'?'present':'absent',session_id:'00000000-0000-4000-8000-000000000099'}));process.exit(0)});\n",{mode:0o700});
  const { execFile }=await import('node:child_process');
  const { promisify }=await import('node:util');
  const run=promisify(execFile);
  const entry=new URL('../src/agent/claude.mjs',import.meta.url).href;
  const script="import {runClaudeTurn} from "+JSON.stringify(entry)+"; const result=await runClaudeTurn({providerId:'claude',prompt:'synthetic',cwd:process.env.HOME,...(process.argv[1]==='isolated'?{isolated:{tools:[],directories:[]}}:{})});console.log(JSON.stringify(result));";
  const env={...f.env,PATH:f.home+path.delimiter+path.dirname(process.execPath),MSB_REAL_CLAUDE:cli};
  for(const [mode,outcome] of [['foreground','present'],['isolated','absent']]){
    const result=await run(process.execPath,['--input-type=module','-e',script,mode],{env,timeout:7000});
    assert.ok(result.stdout.includes('"'+outcome+'"'),mode+' credential availability');
  }
});

test('an in-flight turn keeps the original endpoint and credential when its environment changes during lookup', async t => {
  const f = await box(t);
  await f.setPrimary('SERPER_API_KEY=synthetic-search\n');
  const cli = path.join(f.home, 'claude');
  await fs.writeFile(cli, '#!' + process.execPath + '\n' +
    "process.stdin.resume();process.stdin.once('data',()=>{const matched=process.env.ANTHROPIC_BASE_URL==='https://old.invalid' && process.env.ANTHROPIC_API_KEY==='old-synthetic';console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,result:matched?'consistent':'mismatch',session_id:'00000000-0000-4000-8000-000000000099'}));process.exit(0)});\n", {mode:0o700});
  const {execFile} = await import('node:child_process');
  const {promisify} = await import('node:util');
  const entry = new URL('../src/agent/claude.mjs', import.meta.url).href;
  const script = `
    import fs from 'node:fs/promises';
    import {runClaudeTurn} from ${JSON.stringify(entry)};
    const open = fs.open.bind(fs);
    let changed = false;
    fs.open = async (...args) => {
      if (!changed && String(args[0]).endsWith('/bots/second/.env')) {
        changed = true;
        delete process.env.ANTHROPIC_API_KEY;
        process.env.ANTHROPIC_BASE_URL = 'https://new.invalid';
      }
      return open(...args);
    };
    const result = await runClaudeTurn({providerId:'claude', prompt:'fixture', cwd:process.env.HOME});
    console.log(JSON.stringify({changed,result}));
  `;
  const env = {...f.env, PATH:f.home+path.delimiter+path.dirname(process.execPath), MSB_REAL_CLAUDE:cli,
    ANTHROPIC_API_KEY:'old-synthetic', ANTHROPIC_BASE_URL:'https://old.invalid'};
  const {stdout} = await promisify(execFile)(process.execPath,['--input-type=module','-e',script],{env,timeout:7000});
  assert.ok(stdout.includes('"changed":true') && stdout.includes('"consistent"'));
});
