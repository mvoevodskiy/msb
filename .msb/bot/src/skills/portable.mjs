/**
 * Per-bot Markdown skills for adapters without native discovery. [Catalog](./catalog.mjs)
 * and [turn](../agent/turn.mjs) share the same reader. Only an explicit owner request
 * includes the body in a turn. [Tests](../../tests/portable-skills.test.mjs).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import {botRoot} from '../paths.mjs';

export const portableProvider = id => ['cursor','grok','qwen','openai'].includes(id);
export const portableRoot = env => path.join(botRoot(env),'skills');
const valid = /^[a-z0-9][a-z0-9-]{1,48}$/;

async function read(root,name) {
  if (!valid.test(name)) return;
  const file = path.join(root,name,'SKILL.md');
  try {
    if (await fs.realpath(file) !== path.join(await fs.realpath(root),name,'SKILL.md')) return;
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > 256000) return;
    const content = await fs.readFile(file,'utf8');
    const match = /^---\nname: (.+)\ndescription: (.+)\n---\n\n([\s\S]+)$/.exec(content);
    if (!match || match[1] !== name) return;
    const description = JSON.parse(match[2]);
    if (typeof description !== 'string') return;
    return {body:match[3],row:{providerId:'portable',name,description,root,path:name,
      fullPath:file,source:'workspace',type:'user',size:stat.size,disabled:false}};
  } catch { return; }
}

export async function portableCatalog(env) {
  const root = portableRoot(env);
  const rows = [];
  for (const name of await fs.readdir(root).catch(()=>[])) {
    const skill = await read(root,name);
    if (skill) rows.push(skill.row);
  }
  return rows;
}

export async function portableInstructions(prompt,env) {
  const match = /^навык\s+([a-z0-9-]+)(?=\s|:|$)/iu.exec(prompt);
  if (!match) return '';
  const skill = await read(portableRoot(env),match[1].toLowerCase());
  return skill ? 'Навык по запросу пользователя, в пределах текущих полномочий:\n'+skill.body : '';
}
