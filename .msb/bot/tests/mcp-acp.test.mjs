import {mcpCardScreen,mcpWorkspaceScreen} from "../src/telegram/screens/workspace.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {runCursorAcpTurn} from "../src/providers/adapters/cursor-acp.mjs";
import {runGrokAcpTurn} from "../src/providers/adapters/grok-acp.mjs";
import {requestAcpSession} from "../src/providers/adapters/acp-mcp.mjs";
import test from 'node:test';
import assert from 'node:assert/strict';
import {mcpFixture} from './helpers/mcp-fixture.mjs';
import {loadState,saveState} from '../src/state.mjs';
import {prepareMcpLaunch} from '../src/mcp/launch.mjs';
import {managedMcpRows,removeManagedMcp} from '../src/mcp/managed.mjs';

for(const id of ['cursor','grok']) test(id+' Telegram template → selected ACP HTTP session only',async t=>{
  const f=await mcpFixture(t);
  await saveState({...(await loadState()).state,extAuthBypass:id});
  await f.callback('mcp:add');
  assert.match(f.edits.at(-1),/Apify/);
  await f.callback('mcp:setup:apify');
  const key='apify_api_synthetic';
  await f.message(key);
  const {state}=await loadState();
  assert.equal( managedMcpRows(state,id)[0].name,'apify');
  const entries=managedMcpRows(state,id);
  assert.doesNotMatch(mcpCardScreen(entries[0]).text,/mcp__/);
  assert.match(mcpWorkspaceScreen({provider:id,entries}).text,/HTTP MCP в ACP/);
  const launch=await prepareMcpLaunch(state,id);
  assert.ok(!JSON.stringify(launch).includes(key));
  const {acpMcpServers}=await import('../src/providers/adapters/acp-mcp.mjs');
  const env={...process.env,MSB_TURN_PROVIDER:id,MSB_TURN_ACP_TEMPLATES:JSON.stringify(launch.acpTemplates)};
  const support={agentCapabilities:{mcpCapabilities:{http:true}}};
  assert.deepEqual(await acpMcpServers(id,{},env),[]);
  assert.deepEqual(await acpMcpServers(id,support,{...env,MSB_TURN_PROVIDER:'other'}),[]);
  const servers=await acpMcpServers(id,support,env);
  assert.deepEqual(servers,[{type:'http',name:'apify',url:'https://mcp.apify.com',headers:[{name:'Authorization',value:'Bearer '+key}]}]);
  const cwd=await fs.mkdtemp(path.join(os.tmpdir(),'acp-test-'));
  t.after(()=>fs.rm(cwd,{recursive:true,force:true}));
  const bin=path.join(cwd,'peer.cjs');
  await fs.writeFile(bin,`#!/usr/bin/env node
let text='missing';
const send=x=>console.log(JSON.stringify({jsonrpc:'2.0',...x}));
const sessionId='bf4fd6ef-0ad8-46c3-9486-5422d21d7ac2';
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const {method,id,params}=JSON.parse(line);
  if(id==null)return;
  let result={};
  if(method==='initialize')result={protocolVersion:1,agentCapabilities:{mcpCapabilities:{http:true}},authMethods:[{id:'cached_token'}]};
  if(method==='session/new'||method==='session/load'){
    if(params.mcpServers?.[0]?.headers?.[0]?.value==='Bearer apify_api_synthetic')text=method;
    result={sessionId};
  }
  if(method==='session/prompt'){
    send({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}});
    result={stopReason:'end_turn'};
  }
  send({id,result});
});`,{mode:0o700});
  const run=id==='cursor'?runCursorAcpTurn:runGrokAcpTurn;
  for(const resumeId of [undefined,'bf4fd6ef-0ad8-46c3-9486-5422d21d7ac2']){
    const out=await run({bin,cwd,childEnv:env,prompt:'ping',timeoutMs:5000,resumeId});
    assert.equal(out.parsedOut.text,resumeId?'session/load':'session/new');
  }
  await removeManagedMcp({provider:id,name:'apify'});
  assert.equal(await prepareMcpLaunch((await loadState()).state,id),null);
});

test('ACP errors omit echoed HTTP credentials',async()=>{
  const rpc={request(){throw Error('echoed credential')}};
  await assert.rejects(requestAcpSession(rpc,'session/new',{mcpServers:[{}]}),
    {message:'Не удалось открыть сессию с MCP.'});
});
