/** Agent-neutral work protocol, git block, project knowledge and chat-only persona trimming. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildSystemPrompt, ROUTING_RELEVANT } from '../src/agent/system-prompt.mjs';
import { findGitRoot, projectKnowledgePrompt, stripChatOnly, workProtocolPrompt } from '../src/agent/work-protocol.mjs';

async function tree(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'msb-work-protocol-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const workspace = path.join(home, 'workspace'), project = path.join(home, 'projects', 'alpha');
  await fs.mkdir(workspace, { recursive: true }); await fs.mkdir(project, { recursive: true });
  return { home, workspace, project, env: { HOME: home, MSB_WORKSPACE_DIR: workspace, MSB_RUNTIME_ROOT: path.join(home, '.msb') } };
}
const PROVIDER_WORDS = /claude|codex|cursor|grok|qwen|openai|anthropic|gpt|opus|sonnet/i;

test('work protocol is agent- and model-neutral and covers verify and report', () => {
  const text = workProtocolPrompt();
  assert.doesNotMatch(text, PROVIDER_WORDS);
  for (const word of ['бриф', 'критерий готовности', 'план', 'Проверь', 'Отчёт']) assert.ok(text.includes(word), word);
  assert.doesNotMatch(text, /git/i, 'git steps are not part of the general protocol');
});

test('git block appears only inside a repository and carries exactly one commit-policy line', async t => {
  const f = await tree(t);
  const plain = await buildSystemPrompt({ env: f.env, workspace: f.workspace, cwd: f.project, userText: 'x' });
  assert.ok(plain.includes('## Порядок работы'));
  assert.equal(plain.includes('## Git-репозиторий'), false);
  await fs.mkdir(path.join(f.project, '.git'));
  const repo = await buildSystemPrompt({ env: f.env, workspace: f.workspace, cwd: f.project, userText: 'x' });
  assert.ok(repo.includes('## Git-репозиторий'));
  assert.match(repo, /Не коммить без просьбы\./, 'default policy');
  const perStep = await buildSystemPrompt({ env: f.env, workspace: f.workspace, cwd: f.project, userText: 'x', commitPolicy: 'per-step' });
  assert.match(perStep, /Коммить после каждого значимого шага/);
  assert.doesNotMatch(perStep, /Не коммить без просьбы|Один коммит/);
  assert.match(perStep, /Push, переписывание истории/);
  assert.equal(await findGitRoot(path.join(f.project, 'sub', 'dir'), { stop: f.home }), f.project);
});

test('project knowledge files are read agent-neutrally, deduplicated and bounded', async t => {
  const f = await tree(t);
  await fs.writeFile(path.join(f.project, 'AGENTS.md'), 'agents-rule');
  await fs.symlink(path.join(f.project, 'AGENTS.md'), path.join(f.project, 'CLAUDE.md'));
  await fs.writeFile(path.join(f.project, 'PROJECT.md'), 'p'.repeat(500));
  const text = await projectKnowledgePrompt(f.project, { budget: 100 });
  assert.equal(text.split('agents-rule').length, 2, 'a linked duplicate is read once');
  assert.ok(text.includes('обрезано'));
  const prompt = await buildSystemPrompt({ env: f.env, workspace: f.workspace, cwd: f.project, userText: 'x' });
  assert.ok(prompt.includes('## Правила проекта'));
  const atWorkspace = await buildSystemPrompt({ env: f.env, workspace: f.workspace, cwd: f.workspace, userText: 'x' });
  assert.equal(atWorkspace.includes('## Правила проекта'), false);
});

test('chat-only persona fragments are dropped on project turns and kept in the workspace', async t => {
  const f = await tree(t);
  await fs.writeFile(path.join(f.workspace, 'SOUL.md'), 'core-persona\n<!-- chat-only -->\nchat-drift-detector\n<!-- /chat-only -->\ntail');
  const work = await buildSystemPrompt({ env: f.env, workspace: f.workspace, cwd: f.project, userText: 'x' });
  const chat = await buildSystemPrompt({ env: f.env, workspace: f.workspace, cwd: f.workspace, userText: 'x' });
  assert.ok(work.includes('core-persona') && work.includes('tail'));
  assert.equal(work.includes('chat-drift-detector'), false);
  assert.ok(chat.includes('chat-drift-detector'));
  assert.equal(stripChatOnly('a<!-- chat-only -->b<!-- /chat-only -->c'), 'ac');
});

test('routing manual is included only when the request is about routing', async t => {
  const f = await tree(t);
  const ordinary = await buildSystemPrompt({ env: f.env, workspace: f.workspace, cwd: f.workspace, userText: 'Сделай отчёт' });
  assert.equal(ordinary.includes('Маршрутизация режимов задачи'), false);
  const asked = await buildSystemPrompt({ env: f.env, workspace: f.workspace, cwd: f.workspace, userText: 'Настрой маршрутизацию задач' });
  assert.ok(asked.includes('Маршрутизация режимов задачи'));
  assert.ok(ROUTING_RELEVANT.test('/type make'));
});

test('shipped seed SOUL marks chat-only fragments and names no agent-specific memory tools', async () => {
  const soul = await fs.readFile(new URL('../../../bootstrap/workspace-seed/SOUL.md', import.meta.url), 'utf8');
  assert.match(soul, /<!-- chat-only -->[\s\S]*Drift Detector[\s\S]*<!-- \/chat-only -->/);
  assert.doesNotMatch(soul, /update_memory|save_note/);
});
