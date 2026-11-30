/**
 * Настройки копий этого бота: куда слать и ключи своего облака.
 * Файл `{профиль}/backup/config.json`, режим 0600. В чат значения не отдаются.
 * Диалог пишет сюда через [формы](../telegram/forms/backup.mjs).
 * Проверка: [backup-dialog](../../tests/backup-dialog.test.mjs).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { msbRoot } from '../paths.mjs';

export const DEFAULT_KEEP = 14;

function configPath(env) {
  return path.join(msbRoot(env), 'backup', 'config.json');
}

export function emptyConfig() {
  return { version: 1, destination: 'local', keep: DEFAULT_KEEP, yandex: {}, gdrive: {} };
}

export async function readConfig(env = process.env) {
  try {
    const parsed = JSON.parse(await fs.readFile(configPath(env), 'utf8'));
    return { ...emptyConfig(), ...parsed, yandex: parsed.yandex || {}, gdrive: parsed.gdrive || {} };
  } catch (err) {
    if (err.code === 'ENOENT') return emptyConfig();
    throw err;
  }
}

export async function writeConfig(env, config) {
  const file = configPath(env);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await fs.chmod(path.dirname(file), 0o700);
  const tmp = `${file}.tmp-${process.pid}`;
  await fs.writeFile(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  await fs.chmod(tmp, 0o600);
  await fs.rename(tmp, file);
  await fs.chmod(file, 0o600);
  return config;
}

export async function updateConfig(env, change) {
  const next = await change(await readConfig(env));
  return writeConfig(env, next);
}
