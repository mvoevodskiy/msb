/**
 * Synthetic native executables used through the real core and provider shim.
 * [Launch](../mcp-launch.test.mjs) and [native removal](../mcp-native-remove.test.mjs).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { CODEX_CLI_VERSION } from '../../src/providers/codex-native.mjs';

export const apifyA='apify_api_fixture_launch_a';
export const apifyB='apify_api_fixture_launch_b';
export const supadata='sd_fixture_launch';
const modelThread='0199a213-81c0-7800-8aa1-bbab2a035a53';
const shim=new URL('../../../../.msb/bot/src/providers/shim/run-turn.mjs',import.meta.url).href;

export async function nativeFixtures(f) {
  const log=path.join(f.home,'mcp-launch.jsonl');
  const collision=path.join(f.home,'collision');
  const hold=path.join(f.home,'hold-config-read');
  const readError=path.join(f.home,'error-config-read');
  const response=path.join(f.home,'model-response.json');
  const nativeClaude=path.join(f.home,'native-claude.mjs');
  const bin=path.join(f.home,'.local/bin');
  const configuration={log,collision,hold,readError,response,apifyA,apifyB,supadata,modelThread};
  const claudeSource=`import fs from 'node:fs';
import readCliPrompt from ${JSON.stringify(new URL('./read-cli-prompt.cjs',import.meta.url).href)};
const data=${JSON.stringify(configuration)};
const argv=process.argv.slice(2);
if(argv.includes('--version')){console.log('2.1.154 (Claude Code)');process.exit(0);}
const prompt=await readCliPrompt(process.stdin,argv);
const index=argv.indexOf('--mcp-config'),config=index>=0?argv[index+1]:null;
const file=config&&!config.startsWith('{')?config:null;
const projection=file?fs.readFileSync(file,'utf8'):config;
fs.appendFileSync(data.log,JSON.stringify({kind:'claude',argv,prompt,cwd:process.cwd(),file,projection,
  mode:file?fs.statSync(file).mode&0o777:null,
  correct:process.env.MSB_MCP_SUPADATA_TOKEN===data.supadata,
  hasDedicated:Boolean(process.env.MSB_MCP_SUPADATA_TOKEN),
  correctApify:process.env.MSB_MCP_APIFY_TOKEN===data.apifyB})+'\\n');
const reply=fs.existsSync(data.response)?JSON.parse(fs.readFileSync(data.response,'utf8')):{text:'fixture complete'};
const session_id='fixture-claude-session';
console.log(JSON.stringify({type:'system',subtype:'init',session_id,model:'claude-opus-4-8'}));
if(reply.assistant)console.log(JSON.stringify({type:'assistant',message:{content:[{type:'text',text:reply.text}]}}));
console.log(JSON.stringify({type:'result',subtype:'success',session_id,is_error:Boolean(reply.error),result:reply.text,total_cost_usd:reply.reportedUsd,usage:{input_tokens:1,output_tokens:1}}));`;
  const codexSource=`import fs from 'node:fs';
import path from 'node:path';
import {createInterface} from 'node:readline';
const data=${JSON.stringify(configuration)};
const argv=process.argv.slice(2);
function record(row){fs.appendFileSync(data.log,JSON.stringify(row)+'\\n');}
function presence(){
 return {apify:Boolean(process.env.MSB_MCP_APIFY_TOKEN),supadata:Boolean(process.env.MSB_MCP_SUPADATA_TOKEN)};
}
if(argv[0]==='--version'){console.log('codex-cli ${CODEX_CLI_VERSION}');process.exit(0);}
if(argv.at(-1)==='app-server'){
 if(argv.includes('--profile')){
  record({kind:'codex-app-profile-rejected'});
  console.error('Error: --profile only applies to runtime commands');
  process.exit(1);
 }
 let openedThread,threadMethod,resumeCwd;
 createInterface({input:process.stdin}).on('line',line=>{
  const request=JSON.parse(line);
  if(request.method==='initialize'){console.log(JSON.stringify({id:request.id,result:{}}));return;}
  if(request.method==='initialized')return;
  if(request.method==='thread/start'){
   openedThread=data.modelThread; threadMethod=request.method;
   console.log(JSON.stringify({id:request.id,result:{thread:{id:openedThread}}}));
   return;
  }
  if(request.method==='thread/resume'){
   openedThread=request.params.threadId; threadMethod=request.method; resumeCwd=request.params.cwd;
   console.log(JSON.stringify({id:request.id,result:{thread:{id:request.params.threadId}}}));
   return;
  }
  if(request.method==='turn/start'){
   if(!openedThread || request.params.threadId!==openedThread)process.exit(5);
   const reply=fs.existsSync(data.response)?JSON.parse(fs.readFileSync(data.response,'utf8')):{text:'fixture complete'};
   const prompt=request.params.input.map(item=>item.text || '').join('');
   const apify=process.env.MSB_BOT_ID==='other'?data.apifyB:data.apifyA;
   const index=argv.indexOf('--profile');
   const profileFile=index<0?null:path.join(process.env.CODEX_HOME,argv[index+1]+'.config.toml');
   const profile=profileFile?fs.readFileSync(profileFile,'utf8'):null;
   record({kind:'codex-app-turn',argv,cwd:process.cwd(),threadMethod,threadId:openedThread,prompt,
     input:request.params.input,model:request.params.model,effort:request.params.effort,...presence(),
     profileFile,profile,profileMode:profileFile?fs.statSync(profileFile).mode&0o777:null,
     privateHandoffPresent:Boolean(process.env.MSB_TURN_MCP_CUSTOM),bot:process.env.MSB_BOT_ID,
     correctApify:process.env.MSB_MCP_APIFY_TOKEN===apify,correctSupadata:process.env.MSB_MCP_SUPADATA_TOKEN===data.supadata});
   const turnId='turn-fixture';
   console.log(JSON.stringify({id:request.id,result:{turn:{id:turnId}}}));
   console.log(JSON.stringify({method:'item/completed',params:{threadId:openedThread,turnId,item:{id:'fixture-reply',type:'agentMessage',text:reply.text}}}));
   console.log(JSON.stringify({method:'turn/completed',params:{threadId:openedThread,turn:{id:turnId,status:reply.error?'failed':'completed',error:reply.error?{message:typeof reply.error==='string'?reply.error:'fixture returned error'}:null,items:[]}}}));
   return;
  }
  if(request.method==='thread/compact/start'){
   record({kind:'codex-compact',argv,cwd:process.cwd(),requestedCwd:resumeCwd});
   const {threadId}=request.params;
   console.log(JSON.stringify({id:request.id,result:{}}));
   console.log(JSON.stringify({method:'item/completed',params:{threadId,turnId:'turn-fixture',item:{type:'contextCompaction'}}}));
   console.log(JSON.stringify({method:'turn/completed',params:{threadId,turn:{id:'turn-fixture',status:'completed'}}}));
   return;
  }
  if(request.method!=='config/read')process.exit(3);
  const occupied=fs.existsSync(data.collision)?fs.readFileSync(data.collision,'utf8').trim():'';
  const config={mcp_servers:occupied?{[occupied]:{url:'https://native.invalid',http_headers:{Authorization:'fixture-native-only'}}}:{}};
  const file=path.resolve(process.cwd(),process.env.CODEX_HOME || path.join(process.env.HOME,'.codex'),'config.toml');
  const user={name:{type:'user',file},config};
  record({kind:'codex-read',layers:request.params.includeLayers,pid:process.pid,cwd:process.cwd(),requestedCwd:request.params.cwd,...presence()});
  if(!request.params.includeLayers && fs.existsSync(data.hold))return;
  if(fs.existsSync(data.readError)){console.log(JSON.stringify({id:request.id,error:{code:-32603,message:'fixture unreadable'}}));return;}
  console.log(JSON.stringify({id:request.id,result:{config,layers:[user]}}));
 });
}else if(argv[0]==='exec'||argv.slice(0,3).join(' ')==='-a never exec'){
 const prompt=fs.readFileSync(0,'utf8');
 const reply=fs.existsSync(data.response)?JSON.parse(fs.readFileSync(data.response,'utf8')):{text:'fixture complete'};
 const apify=process.env.MSB_BOT_ID==='other'?data.apifyB:data.apifyA;
 const index=argv.indexOf('--profile');
 const profileFile=index<0?null:path.join(process.env.CODEX_HOME,argv[index+1]+'.config.toml');
 const profile=profileFile?fs.readFileSync(profileFile,'utf8'):null;
 record({kind:'codex-exec',argv,prompt,cwd:process.cwd(),profileFile,profile,profileMode:profileFile?fs.statSync(profileFile).mode&0o777:null,
  privateHandoffPresent:Boolean(process.env.MSB_TURN_MCP_CUSTOM),bot:process.env.MSB_BOT_ID,...presence(),
  correctApify:process.env.MSB_MCP_APIFY_TOKEN===apify,correctSupadata:process.env.MSB_MCP_SUPADATA_TOKEN===data.supadata});
 console.log(JSON.stringify({type:'thread.started',thread_id:data.modelThread}));
 console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:reply.text}}));
 console.log(JSON.stringify({type:reply.error?'turn.failed':'turn.completed',error:reply.error?{message:typeof reply.error==='string'?reply.error:'fixture returned error'}:undefined,usage:{input_tokens:1,output_tokens:1}}));
}else process.exit(4);`;
  await fs.writeFile(log,'',{mode:0o600});
  await fs.writeFile(nativeClaude,claudeSource,{mode:0o600});
  await fs.writeFile(path.join(bin,'claude'),'#!'+process.execPath+'\nawait import('+JSON.stringify(shim)+');\n',{mode:0o700});
  await fs.writeFile(path.join(bin,'codex'),'#!'+process.execPath+'\n'+codexSource,{mode:0o700});
  process.env.MSB_REAL_CLAUDE=nativeClaude;
  process.env.CLAUDE_CODE_OAUTH_TOKEN='fixture-claude-only';
  process.env.OPENAI_API_KEY='fixture-codex-only';
  delete process.env.CODEX_ACCESS_TOKEN;
  return {
    collision,hold,readError,
    async respond(text,{error=false,assistant=false,reportedUsd}={}){await fs.writeFile(response,JSON.stringify({text,error,assistant,reportedUsd}),{mode:0o600});},
    async trace(){return (await fs.readFile(log,'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse);},
  };
}
