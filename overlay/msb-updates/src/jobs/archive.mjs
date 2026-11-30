// Архив выпуска для токена установки.
// Вход: манифест канала и решение viewByToken. Выход: файлы, которые можно отдать.
// Без активной подписки байтов нет. На младшем тарифе нет файлов опции.
// Проверка: tests/jobs.test.mjs.

import { EXTENSIONS_PATH } from './delivery.mjs';

const EXTENSION_PREFIXES = Object.freeze([
  EXTENSIONS_PATH,
  'bot/src/providers/local-ext/',
]);

export function filesForToken(manifest, view) {
  if (!view?.updates) {
    throw Object.assign(new Error('archive_refused'), { code: 'archive_refused' });
  }
  const allowExt = (view.paths || []).includes(EXTENSIONS_PATH);
  const files = (manifest?.files || []).filter((file) => {
    const rel = String(file.path || '');
    if (allowExt) return true;
    return !EXTENSION_PREFIXES.some((prefix) => rel === prefix.replace(/\/$/, '') || rel.startsWith(prefix));
  });
  return {
    channel: manifest?.channel || 'core',
    version: manifest?.version || null,
    files,
  };
}
