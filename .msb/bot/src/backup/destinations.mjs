/**
 * Куда кладётся уже собранный набор.
 * В диалоге по умолчанию только локальный каталог и своё облако (Яндекс.Диск, Google Drive).
 * registerDestination добавляет хранилище на будущее; без inDialog оно не показывается.
 * Проверка: [backup-dialog](../../tests/backup-dialog.test.mjs).
 */
import { gdriveDestination } from './destinations/gdrive.mjs';
import { localDestination } from './destinations/local.mjs';
import { yandexDestination } from './destinations/yandex.mjs';

const BUILTIN = Object.freeze([localDestination, yandexDestination, gdriveDestination]);
const extra = [];

export function registerDestination(dest) {
  if (!dest?.id || BUILTIN.some(item => item.id === dest.id) || extra.some(item => item.id === dest.id)) {
    throw new Error('Хранилище уже зарегистрировано');
  }
  extra.push({ inDialog: false, ...dest });
  return dest;
}

export function clearExtraDestinations() {
  extra.length = 0;
}

export function destinationsForDialog() {
  return [...BUILTIN, ...extra].filter(item => item.inDialog);
}

export function destinationById(id) {
  return [...BUILTIN, ...extra].find(item => item.id === id);
}
