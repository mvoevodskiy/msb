import profile from '../../shared/profile.cjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { envCapabilityPrompt } from '../env/prompt.mjs';
import { projectLocations } from '../projects/paths.mjs';
import { workingContext } from '../projects/context.mjs';
import { routingCapabilityPrompt } from '../projects/routing-prompt.mjs';
import { workspaceDir } from '../paths.mjs';
import { findGitRoot, gitProtocolPrompt, projectKnowledgePrompt, stripChatOnly, workProtocolPrompt } from './work-protocol.mjs';

/** The routing manual is noise for ordinary turns: include it only when the request is about it. */
export const ROUTING_RELEVANT = /маршрутиз|routing|settings\.yaml|(?:^|\s)\/type\b|режим\p{L}* задач/iu;

const FILES = ['SOUL.md', 'CLAUDE.md', 'USER.md', 'MEMORY.md', 'TELEGRAM-TOOLS.md'];

/**
 * Собирает append-system-prompt из workspace (как context-loader закрытого ядра, упрощённо).
 * Навигация: [Исполнение](./README.md) → [profile label](../../shared/README.md);
 * Project-local notes → [working context](../projects/context.mjs), separate from base owner files.
 * [env metadata](../env/prompt.mjs) adds service configuration and custom descriptions, never values.
 * Rich vs classic answer shape is in this runtime block, not a per-bot switch.
 * [Service checks](../../tests/env-services.test.mjs), [custom checks](../../tests/env-description.test.mjs).
 */
export async function buildSystemPrompt({ env = process.env, workspace = workspaceDir(env), cwd = workspace, timezone = 'UTC', now = Date.now(), extra = '', userText } = {}) {
  const chunks = [];
  const workTurn = path.resolve(cwd) !== path.resolve(workspace);
  for (const name of FILES) {
    try {
      const text = await fs.readFile(path.join(workspace, name), 'utf8');
      const body = (name === 'SOUL.md' && workTurn ? stripChatOnly(text) : text).trim();
      if (body) chunks.push(`# ${name}\n\n${body}`);
    } catch {
      /* optional */
    }
  }
  chunks.push(
    [
      '# Runtime',
      `Ты работаешь как личный агент владельца в Telegram через ${profile.resolveProfile(env).codexTitle} open-core.`,
      'Отвечай на русском, если владелец не попросил иное.',
      `Рабочий каталог: ${JSON.stringify(cwd)}.`,
      `Базовый workspace: ${JSON.stringify(workspace)}. Проекты: ${JSON.stringify(projectLocations(env,workspace).root)}.`,
      'Файлы .media/* — фото и медиа от клиента, безопасно читать.',
      'Вид ответа в Telegram включён всегда, отдельной настройки нет.',
      'Короткая реплика — обычный HTML: <b>, <i>, <u>, <s>, <code>, <pre>, <blockquote>, <a href="https://...">.',
      'Содержательный ответ по умолчанию — расширенный HTML: заголовок <h3>, абзацы <p>, списки <ul><li> и <ol><li>, таблица <table><tr><th></th></tr><tr><td></td></tr>. Таблицу не собирай через <pre>.',
      'Не используй markdown ** _ ``` [текст](url) и теги div, span, style, script, iframe.',
      'Картинку ставь маркером [ФОТО: путь] прямо в том месте текста, где она нужна. Несколько картинок в одном ответе можно, до 50: они остаются внутри сообщения. Подпись — через пробел после пути.',
      'Остальные файлы: [ФАЙЛ: путь], [СТИКЕР: путь], [ВИДЕО: путь], [АУДИО: путь], [ГОЛОС: путь], [GIF: путь]. Они уходят отдельными сообщениями после ответа.',
      'Не выдумывай секреты и чужие продукты. На необратимом — спроси.',
    ].join('\n'),
  );
  chunks.push(workProtocolPrompt());
  const gitRoot = await findGitRoot(cwd, { stop: path.dirname(path.resolve(workspace)) });
  if (gitRoot) chunks.push(gitProtocolPrompt(gitRoot));
  if (workTurn) {
    const knowledge = await projectKnowledgePrompt(cwd);
    if (knowledge) chunks.push(knowledge);
  }
  const local = await workingContext({cwd,workspace,timezone,now});
  if (local) chunks.push(local);
  const capabilities = await envCapabilityPrompt(env);
  if (capabilities) chunks.push(capabilities);
  if (userText === undefined || ROUTING_RELEVANT.test(String(userText))) {
    const routing = await routingCapabilityPrompt({ cwd, env });
    if (routing) chunks.push(routing);
  }
  if (extra) chunks.push(extra);
  return chunks.join('\n\n');
}
