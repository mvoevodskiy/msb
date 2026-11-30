// Возврат одной копии на установке. Набор и метка проверяются до отправки на сервер.
// Пустая метка — последняя локальная копия. Проверка: tests/backup-restore.test.mjs.

const KINDS = new Set(['projects', 'workspace', 'bot']);
const STORES = new Set(['local', 'yandex', 'gdrive']);
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{6}Z$/;

export function backupRestoreRequest(input) {
  const kind = String(input?.kind || input?.backup_kind || '');
  const storage = String(input?.storage || input?.backup_storage || 'local');
  const stamp = String(input?.stamp || input?.backup_stamp || '').trim();
  if (!KINDS.has(kind) || !STORES.has(storage)) return null;
  if (stamp && !STAMP.test(stamp)) return null;
  if (storage !== 'local' && !stamp) return null;
  return { kind, storage, stamp: stamp || null };
}

export function buildBackupRestoreScript({ kind, storage = 'local', stamp = null, home = '/home/client' }) {
  const spec = backupRestoreRequest({ kind, storage, stamp });
  if (!spec) throw Object.assign(new Error('bad restore'), { code: 'bad_restore' });
  if (!/^\/home\/[a-z][a-z0-9]{0,31}$/.test(home)) {
    throw Object.assign(new Error('bad home'), { code: 'bad_restore' });
  }
  const user = home.slice('/home/'.length);
  const stampLine = spec.stamp ? `MSB_RESTORE_STAMP='${spec.stamp}'` : '';
  return `#!/bin/bash
set -euo pipefail
id ${user} >/dev/null 2>&1 || { echo MSB_BACKUP_NO_USER; exit 1; }
sudo -n -u ${user} env HOME='${home}' MSB_WORKSPACE_DIR='${home}/workspace' MSB_BOT_ROOT='${home}/.msb/bot' MSB_RESTORE_KIND='${spec.kind}' MSB_RESTORE_STORAGE='${spec.storage}' ${stampLine} node --input-type=module <<'JS'
import { pathToFileURL } from 'node:url';
const mod = await import(pathToFileURL(process.env.MSB_BOT_ROOT + '/src/backup/run.mjs').href);
const kind = process.env.MSB_RESTORE_KIND;
const storage = process.env.MSB_RESTORE_STORAGE;
const stamp = process.env.MSB_RESTORE_STAMP || '';
const env = { ...process.env, HOME: process.env.HOME };
const result = stamp
  ? await mod.restoreCopy({ kind, storage, stamp, env })
  : await mod.restoreLatest({ kind, env });
console.log('MSB_BACKUP_RESTORED');
console.log(String(result?.message || '').slice(0, 300));
JS
`;
}
