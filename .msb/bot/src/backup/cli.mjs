/**
 * Тот же набор действий, что диалог «Резервные копии», без вывода секретов.
 * Портал вызывает этот файл на установке. Вход: аргумент и, для ключей, stdin.
 * Выход: одна строка JSON. Проверка: [backup-cli](../../tests/backup-cli.test.mjs).
 */
import { readFileSync } from 'node:fs';
import { forgetGdrive, saveGdrive } from './destinations/gdrive.mjs';
import { forgetYandex, saveYandexToken } from './destinations/yandex.mjs';
import { KIND_IDS } from './kinds.mjs';
import { publicError, backupStatus, listCopies, restoreCopy, runBackup, selectDestination } from './run.mjs';

const [cmd, a, b, c] = process.argv.slice(2);

function out(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

try {
  if (cmd === 'status') out({ ok: true, ...(await backupStatus()) });
  else if (cmd === 'list' && KIND_IDS.includes(a)) out({ ok: true, ...(await listCopies({ kind: a })) });
  else if (cmd === 'run' && KIND_IDS.includes(a)) out({ ok: true, ...(await runBackup({ kind: a })) });
  else if (cmd === 'restore' && KIND_IDS.includes(a)) {
    out({ ok: true, ...(await restoreCopy({ kind: a, storage: b, stamp: c })) });
  } else if (cmd === 'select') {
    await selectDestination(a, { env: process.env });
    out({ ok: true, ...(await backupStatus()) });
  } else if (cmd === 'forget' && a === 'yandex') {
    await forgetYandex({ env: process.env });
    out({ ok: true, ...(await backupStatus()) });
  } else if (cmd === 'forget' && a === 'gdrive') {
    await forgetGdrive({ env: process.env });
    out({ ok: true, ...(await backupStatus()) });
  } else if (cmd === 'save-yandex') {
    await saveYandexToken(readFileSync(0, 'utf8'), { env: process.env });
    out({ ok: true, connected: true });
  } else if (cmd === 'save-gdrive') {
    await saveGdrive(readFileSync(0, 'utf8'), { env: process.env });
    out({ ok: true, connected: true });
  } else {
    out({ ok: false, error: 'Неизвестная команда' });
    process.exitCode = 2;
  }
} catch (err) {
  out({ ok: false, error: publicError(err) });
  process.exitCode = 1;
}
