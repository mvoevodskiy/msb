/**
 * Кнопки резервных копий. Секреты принимает [форма](../forms/backup.mjs), не этот маршрут.
 * Наборы физически разные; хранилище — локально или своё облако.
 * Проверка: [backup-dialog](../../../tests/backup-dialog.test.mjs).
 */
import { KIND_IDS } from '../../backup/kinds.mjs';
import { publicError, backupStatus, listCopies, restoreCopy, runBackup, selectDestination } from '../../backup/run.mjs';
import { forgetGdrive } from '../../backup/destinations/gdrive.mjs';
import { forgetYandex } from '../../backup/destinations/yandex.mjs';
import {
  backupCloudScreen,
  backupDestinationScreen,
  backupGdrivePrompt,
  backupKindScreen,
  backupListScreen,
  backupPickScreen,
  backupBusy,
  backupProgress,
  backupScreen,
  backupYandexPrompt,
  decodeCopyChoice,
} from '../screens/backup.mjs';
import { UNHANDLED } from './shared.mjs';

function kindFrom(data, prefix) {
  const kind = data.slice(prefix.length).split(':')[0];
  return KIND_IDS.includes(kind) ? kind : null;
}

async function home(show, env, note) {
  return show(backupScreen(await backupStatus(env), note));
}

export async function handleBackupRoute({ data, show, chatId, pending, env = process.env }) {
  if (!data.startsWith('settings:backup')) return UNHANDLED;
  pending.delete(chatId);
  try {
    if (data === 'settings:backup') return home(show, env);
    const kind = kindFrom(data, 'settings:backup:kind:');
    if (data.startsWith('settings:backup:kind:') && kind && data === `settings:backup:kind:${kind}`) {
      return show(backupKindScreen(kind, await backupStatus(env)));
    }
    const runKind = kindFrom(data, 'settings:backup:run:');
    if (runKind && data === `settings:backup:run:${runKind}`) {
      await show(backupProgress(runKind));
      const result = await runBackup({ kind: runKind, env });
      return show(backupKindScreen(runKind, await backupStatus(env), result.message));
    }
    const list = data.match(/^settings:backup:list:(projects|workspace|bot):(\d+)$/);
    if (list) {
      await show(backupBusy('Смотрю список копий…'));
      const listed = await listCopies({ kind: list[1], env });
      return show(backupListScreen(list[1], { ...listed, page: Number(list[2]) }));
    }
    const pick = data.match(/^settings:backup:pick:([pwb]):([lyg]):(\d{4}-\d{2}-\d{2}T\d{6}Z)$/);
    if (pick) {
      const choice = decodeCopyChoice(pick[1], pick[2], pick[3]);
      if (!choice) return UNHANDLED;
      return show(backupPickScreen(choice.kind, choice.storage, choice.stamp));
    }
    const yes = data.match(/^settings:backup:yes:([pwb]):([lyg]):(\d{4}-\d{2}-\d{2}T\d{6}Z)$/);
    if (yes) {
      const choice = decodeCopyChoice(yes[1], yes[2], yes[3]);
      if (!choice) return UNHANDLED;
      await show(backupBusy('Возвращаю выбранную копию…'));
      try {
        const result = await restoreCopy({ ...choice, env });
        return show(backupKindScreen(choice.kind, await backupStatus(env), result.message));
      } catch (err) {
        const listed = await listCopies({ kind: choice.kind, env }).catch(() => ({ items: [], problems: [] }));
        return show(backupListScreen(choice.kind, listed, publicError(err)));
      }
    }
    if (data === 'settings:backup:dest') return show(backupDestinationScreen(await backupStatus(env)));
    if (data === 'settings:backup:dest:local') {
      await selectDestination('local', { env });
      return home(show, env, 'Дальше копии сохраняются локально.');
    }
    if (data === 'settings:backup:cloud') return show(backupCloudScreen(await backupStatus(env)));
    if (data === 'settings:backup:cloud:yandex') {
      await selectDestination('yandex', { env });
      return home(show, env, 'Дальше копии идут на Яндекс.Диск.');
    }
    if (data === 'settings:backup:cloud:gdrive') {
      await selectDestination('gdrive', { env });
      return home(show, env, 'Дальше копии идут на Google Drive.');
    }
    if (data === 'settings:backup:cloud:yandex:token') {
      pending.set(chatId, 'backup-yandex-token');
      return show(backupYandexPrompt());
    }
    if (data === 'settings:backup:cloud:gdrive:token') {
      pending.set(chatId, 'backup-gdrive');
      return show(backupGdrivePrompt());
    }
    if (data === 'settings:backup:cloud:yandex:forget') {
      await forgetYandex({ env });
      return show(backupCloudScreen(await backupStatus(env)));
    }
    if (data === 'settings:backup:cloud:gdrive:forget') {
      await forgetGdrive({ env });
      return show(backupCloudScreen(await backupStatus(env)));
    }
  } catch (err) {
    return home(show, env, publicError(err));
  }
  return UNHANDLED;
}
