// Секрет установки: ключ хостинга и доступ к модели. В карточку и текст заявки не пишется.
// Вход: каталог данных и id установки. Выход: файл data/install-secrets/<id>.json.
// Проверка: tests/provision.test.mjs.

import path from 'node:path';
import { readJson, writeJsonAtomic } from '../util.mjs';

function safeId(installationId) {
  const id = String(installationId || '');
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) {
    throw Object.assign(new Error('bad_installation'), { code: 'bad_installation', status: 400 });
  }
  return id;
}

function fileOf(dataDir, installationId) {
  return path.join(dataDir, 'install-secrets', `${safeId(installationId)}.json`);
}

export async function readInstallSecret(dataDir, installationId) {
  return readJson(fileOf(dataDir, installationId), null);
}

export async function writeInstallSecret(dataDir, installationId, patch) {
  const file = fileOf(dataDir, installationId);
  const current = await readJson(file, {});
  const next = { ...(current || {}), ...patch };
  await writeJsonAtomic(file, next);
  return next;
}

export function createInstallSecrets(dataDir) {
  return {
    read: (installationId) => readInstallSecret(dataDir, installationId),
    write: (installationId, patch) => writeInstallSecret(dataDir, installationId, patch),
  };
}
