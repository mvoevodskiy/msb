import profile from '../../shared/profile.cjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { envCapabilityPrompt } from '../env/prompt.mjs';
import { projectLocations } from '../projects/paths.mjs';
import { workingContextBlocks } from '../projects/context.mjs';
import { routingCapabilityPrompt } from '../projects/routing-prompt.mjs';
import { workspaceDir } from '../paths.mjs';
import { filterMemory } from './memory-filter.mjs';
import { rolePrompt, rosterPrompt } from '../bots/team.mjs';
import { findGitRoot, gitProtocolPrompt, projectKnowledgePrompt, stripChatOnly, workProtocolPrompt } from './work-protocol.mjs';

/** The routing manual is noise for ordinary turns: include it only when the request is about it. */
export const ROUTING_RELEVANT = /маршрутиз|routing|settings\.yaml|(?:^|\s)\/type\b|режим\p{L}* задач/iu;

const FILES = ['SOUL.md', 'AGENTS.md', 'CLAUDE.md', 'USER.md', 'PREFERENCES.md', 'MEMORY.md', 'TELEGRAM-TOOLS.md'];

/**
 * Собирает append-system-prompt из workspace (как context-loader закрытого ядра, упрощённо).
 * Навигация: [Исполнение](./README.md) → [profile label](../../shared/README.md);
 * Project-local notes → [working context](../projects/context.mjs), separate from base owner files.
 * [env metadata](../env/prompt.mjs) adds service configuration and custom descriptions, never values.
 * Rich vs classic answer shape is in this runtime block, not a per-bot switch.
 * [Service checks](../../tests/env-services.test.mjs), [custom checks](../../tests/env-description.test.mjs).
 */
export async function buildSystemPrompt(options = {}) {
  return (await buildSystemPromptSections(options)).sections.map(section => section.text).join('\n\n');
}

/**
 * The same prompt as keyed sections. A key names a stable part (an owner file, the
 * runtime block, a note), so [the context ledger](./context-ledger.mjs) can send a
 * resumed native session only the parts whose content changed. files lists the
 * absolute paths an agent can re-read when its session lost the opening context.
 */
export async function buildSystemPromptSections({ env = process.env, workspace = workspaceDir(env), cwd = workspace, timezone = 'UTC', now = Date.now(), extra = '', userText, commitPolicy, projects = [] } = {}) {
  const sections = [];
  const files = [];
  const add = (key, text, file) => { if (text) sections.push({ key, text }); if (text && file) files.push(file); };
  const workTurn = path.resolve(cwd) !== path.resolve(workspace);
  let commonRules;
  for (const name of FILES) {
    const file = path.join(workspace, name);
    try {
      const text = await fs.readFile(file, 'utf8');
      const body = name === 'MEMORY.md'
        ? filterMemory(text, { botId: profile.botId(env), projects, file }).text
        : (name === 'SOUL.md' && workTurn ? stripChatOnly(text) : text).trim();
      if (name === 'AGENTS.md') commonRules = body;
      if (name === 'CLAUDE.md' && commonRules === body) continue;
      if (body) add('file:' + name, '# ' + name + '\n\n' + body, file);
    } catch {
      /* optional */
    }
  }
  add('runtime', [
      '# Runtime',
      'Ты работаешь как личный агент владельца в Telegram через ' + profile.resolveProfile(env).codexTitle + ' open-core.',
      'Отвечай на русском, если владелец не попросил иное.',
      'Рабочий каталог: ' + JSON.stringify(cwd) + '.',
      'Базовый workspace: ' + JSON.stringify(workspace) + '. Проекты: ' + JSON.stringify(projectLocations(env,workspace).root) + '.',
      'Файлы .media/* — фото и медиа от клиента, безопасно читать.',
      'Вид ответа в Telegram включён всегда, отдельной настройки нет.',
      'Короткая реплика — обычный HTML: <b>, <i>, <u>, <s>, <code>, <pre>, <blockquote>, <a href="https://...">.',
      'Содержательный ответ по умолчанию — расширенный HTML: заголовок <h3>, абзацы <p>, списки <ul><li> и <ol><li>, таблица <table><tr><th></th></tr><tr><td></td></tr>. Таблицу не собирай через <pre>.',
      'Не используй markdown ** _ ``` [текст](url) и теги div, span, style, script, iframe.',
      'Картинку ставь маркером [ФОТО: путь] прямо в том месте текста, где она нужна. Несколько картинок в одном ответе можно, до 50: они остаются внутри сообщения. Подпись — через пробел после пути.',
      'Остальные файлы: [ФАЙЛ: путь], [СТИКЕР: путь], [ВИДЕО: путь], [АУДИО: путь], [ГОЛОС: путь], [GIF: путь]. Они уходят отдельными сообщениями после ответа.',
      'Не выдумывай секреты и чужие продукты. На необратимом — спроси.',
    ].join('\n'));
  add('role', await rolePrompt(env).catch(() => ''));
  add('team', await rosterPrompt(env).catch(() => ''));
  add('protocol', workProtocolPrompt());
  const gitRoot = await findGitRoot(cwd, { stop: path.dirname(path.resolve(workspace)) });
  if (gitRoot) add('git', gitProtocolPrompt(gitRoot, { commitPolicy }));
  if (workTurn) add('knowledge', await projectKnowledgePrompt(cwd));
  for (const block of await workingContextBlocks({cwd,workspace,timezone,now})) {
    add('note:' + block.file, '## ' + block.title + '\n' + block.text, block.file);
  }
  add('services', await envCapabilityPrompt(env));
  if (userText === undefined || ROUTING_RELEVANT.test(String(userText))) {
    add('routing', await routingCapabilityPrompt({ cwd, env }));
  }
  add('extra', extra);
  return { sections, files };
}
