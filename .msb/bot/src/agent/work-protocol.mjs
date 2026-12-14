/**
 * Agent- and model-neutral work protocol for every turn, plus project knowledge files.
 * Plain text only: no tool names, no provider wording. Git steps appear only for a
 * git repository; the commit line follows the owner's structured setting ([work settings](./work-settings.mjs)).
 * Used by [system prompt](./system-prompt.mjs). Checks: tests/work-protocol.test.mjs.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { commitPolicyLine } from './work-settings.mjs';

/** Agent-neutral names of per-project knowledge files, in reading order. */
export const PROJECT_KNOWLEDGE_FILES = Object.freeze(['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', 'PROJECT.md']);
export const PROJECT_KNOWLEDGE_BUDGET = 16000;

export function workProtocolPrompt() {
  return [
    '## Порядок работы',
    '1. Пойми запрос. Короткая реплика обычно продолжает текущий разговор: восстанови предмет из контекста (прошлые сообщения, цитата, активная задача, заметки), а не начинай с нуля.',
    '2. Составь для себя бриф: цель; исходные данные (файлы, ссылки, материалы); ограничения (предпочтения владельца, правила проекта); критерий готовности. Спрашивай, только если без ответа нельзя выбрать направление; иначе действуй и назови принятые допущения.',
    '3. Задачу из нескольких шагов, с несколькими файлами или с последствиями начни с короткого плана.',
    '4. Выполни.',
    '5. Проверь результат способом, подходящим задаче: программа — тестами, сборкой или запуском; документ или текст — перечитыванием готового результата целиком; публикация или отправка — проверкой, что она действительно появилась; внешний вид — снимком экрана, если это доступно. Без проверки не пиши «готово»; если проверить нельзя, так и скажи.',
    '6. Отчёт коротко: что сделано, как проверено, что осталось открытым или ждёт решения владельца.',
  ].join('\n');
}

export function gitProtocolPrompt(root, { commitPolicy } = {}) {
  return [
    '## Git-репозиторий',
    'Рабочий каталог входит в git-репозиторий ' + JSON.stringify(root) + '.',
    '- Перед правками посмотри состояние рабочей копии. Чужие незакоммиченные изменения не трогай и не включай в свои коммиты.',
    '- ' + commitPolicyLine(commitPolicy),
    '- Push, переписывание истории и сброс чужих изменений — только по прямому поручению.',
    '- Перед отчётом просмотри свой diff.',
  ].join('\n');
}

/** Nearest repository root at or above dir, bounded by stop (exclusive of its parents). */
export async function findGitRoot(dir, { stop, depth = 8 } = {}) {
  let current = path.resolve(dir);
  const limit = stop ? path.resolve(stop) : null;
  for (let i = 0; i < depth; i++) {
    try {
      await fs.stat(path.join(current, '.git'));
      return current;
    } catch { /* keep walking */ }
    const parent = path.dirname(current);
    if (parent === current || (limit && current === limit)) return null;
    current = parent;
  }
  return null;
}

function clip(text, limit) {
  return text.length > limit ? text.slice(0, limit) + '\n[...обрезано, полный файл — по пути выше]' : text;
}

/** Project knowledge files of a project directory (not the base workspace), deduplicated. */
export async function projectKnowledgePrompt(dir, { budget = PROJECT_KNOWLEDGE_BUDGET } = {}) {
  const seen = new Set();
  const blocks = [];
  let left = budget;
  for (const name of PROJECT_KNOWLEDGE_FILES) {
    if (left <= 0) break;
    const file = path.join(dir, name);
    let text;
    try {
      const real = await fs.realpath(file);
      if (seen.has(real)) continue;
      seen.add(real);
      text = (await fs.readFile(real, 'utf8')).trim();
    } catch { continue; }
    if (!text || seen.has('content:' + text)) continue;
    seen.add('content:' + text);
    const body = clip(text, left);
    left -= body.length;
    blocks.push('## Правила проекта (' + file + ')\n' + body);
  }
  return blocks.join('\n\n');
}

/** Remove owner-marked chat-only fragments from a persona file on work turns. */
export function stripChatOnly(text) {
  return String(text).replace(/<!--\s*chat-only\s*-->[\s\S]*?<!--\s*\/chat-only\s*-->\n?/gi, '').replace(/\n{3,}/g, '\n\n');
}
