/**
 * Ввод токена Яндекс.Диска и трёх строк Google Drive.
 * Разбор до очереди агента: [dispatcher](../forms.mjs). Значения в ответ не попадают.
 * Проверка: [backup-dialog](../../../tests/backup-dialog.test.mjs).
 */
import { saveGdrive } from '../../backup/destinations/gdrive.mjs';
import { saveYandexToken } from '../../backup/destinations/yandex.mjs';
import { publicError, backupStatus } from '../../backup/run.mjs';
import { backupScreen } from '../screens/backup.mjs';

export const BACKUP_KINDS = new Set(['backup-yandex-token', 'backup-gdrive']);

export async function handleBackupInput({ kind, ctx, text, pending, chatId, env = process.env, fetch }) {
  try {
    if (kind === 'backup-yandex-token') await saveYandexToken(text, { env, fetch });
    else await saveGdrive(text, { env, fetch });
    pending.delete(chatId);
    const view = backupScreen(await backupStatus(env), 'Облако подключено. Ключ в чат не возвращаю.');
    await ctx.reply(view.text, { parse_mode: 'HTML', reply_markup: view.keyboard });
  } catch (err) {
    await ctx.reply(publicError(err));
  }
}
