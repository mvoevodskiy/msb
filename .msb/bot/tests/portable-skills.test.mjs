import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {captureSkillInstallTarget} from '../src/skills/install-target.mjs';
import {processSkillMarkers} from '../src/skills/response-markers.mjs';
import {skillCatalog} from '../src/skills/catalog.mjs';
import {portableInstructions} from '../src/skills/portable.mjs';

test('portable installation, switching, explicit invocation and bot isolation',async t=>{
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'portable-'));
  t.after(()=>fs.rm(home,{recursive:true,force:true}));
  const env={HOME:home,MSB_BOT_ID:'alpha'};
  const marker='[INSTALL_SKILL]{"name":"check-it","description":"Review","body":"Use checklist."}[/INSTALL_SKILL]';
  for(const id of ['cursor','grok','qwen','openai']){
    const target=captureSkillInstallTarget({extAuthBypass:id},env);
    assert.match(await processSkillMarkers(marker,target,{env}),/навык «check-it»/);
  }
  for(const id of ['cursor','grok','qwen','openai','claude','codex']){
    const catalog=await skillCatalog({extAuthBypass:id},{env,readProvider:async()=>({ok:true,entries:[]})});
    assert.equal(catalog.entries[0].name,'check-it');
  }
  assert.match(await portableInstructions('Навык check-it проверь',env),/Use checklist/);
  assert.equal(await portableInstructions('other check-it',env),'');
  assert.equal(await portableInstructions('Навык check-it',{...env,MSB_BOT_ID:'beta'}),'');
  for(const dir of ['.agents','.claude']) assert.equal(await fs.stat(path.join(home,dir)).catch(()=>null),null);
});
