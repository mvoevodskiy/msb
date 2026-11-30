/**
 * Диалог резервных копий: три набора и два способа хранения.
 * Кнопки: [route](../routes/backup.mjs). Текст без секретов.
 * Проверка: [backup-dialog](../../../tests/backup-dialog.test.mjs).
 */
import { InlineKeyboard } from 'grammy';
import { CODE_KIND, CODE_STORAGE, KIND_CODE, KIND_TITLE, STORAGE_CODE, STORAGE_TITLE } from '../../backup/kinds.mjs';
import { escapeHtml } from '../edit.mjs';
import { BLANK } from './shared.mjs';

function buttons(rows) {
  const kb = new InlineKeyboard();
  for (const [label, data] of rows) kb.text(label, data).row();
  return kb;
}

function where(status) {
  if (status.destination === 'yandex') return 'своё облако: Яндекс.Диск';
  if (status.destination === 'gdrive') return 'своё облако: Google Drive';
  return `локально <code>${escapeHtml(status.localRoot)}</code>`;
}

function latestLine(status, kind) {
  const stamp = status.latest?.[kind];
  return `${KIND_TITLE[kind]}: ${stamp ? `<code>${escapeHtml(stamp)}</code>` : 'локальной копии нет'}`;
}

export function backupScreen(status, note = '') {
  return {
    text: [
      '<b>💾 Резервные копии</b>',
      '',
      'Три отдельных набора. Код бота и системные службы сюда не входят.',
      `Сейчас копии идут: ${where(status)}`,
      '',
      latestLine(status, 'projects'),
      latestLine(status, 'workspace'),
      latestLine(status, 'bot'),
      note ? `\n${note}` : '',
      BLANK,
    ].join('\n'),
    keyboard: buttons([
      ['📁 Проекты', 'settings:backup:kind:projects'],
      ['📄 Workspace', 'settings:backup:kind:workspace'],
      ['🤖 Параметры ботов', 'settings:backup:kind:bot'],
      ['☁️ Куда сохранять', 'settings:backup:dest'],
      ['« Назад', 'settings:extras'],
    ]),
  };
}

export function backupKindScreen(kind, status, note = '') {
  const stamp = status.latest?.[kind];
  return {
    text: [
      `<b>${escapeHtml(KIND_TITLE[kind])}</b>`,
      '',
      kind === 'projects' ? 'Каталог projects рядом с workspace. Документы workspace сюда не входят.'
        : kind === 'workspace' ? 'Документы и память workspace. Каталог projects сюда не входит.'
          : 'Настройки, секреты и состояние ботов. Исходники бота не копируются.',
      '',
      `Куда: ${where(status)}`,
      `Последняя локальная: ${stamp ? `<code>${escapeHtml(stamp)}</code>` : 'нет'}`,
      '',
      'Список показывает локальные копии и копии подключённого облака. Одноимённые файлы заменятся, остальные останутся.',
      note ? `\n${note}` : '',
      BLANK,
    ].join('\n'),
    keyboard: buttons([
      ['Сделать копию', `settings:backup:run:${kind}`],
      ['Список копий', `settings:backup:list:${kind}:0`],
      ['« Назад', 'settings:backup'],
    ]),
  };
}

export function displayStamp(stamp) {
  return `${stamp.slice(0, 10)} ${stamp.slice(11, 13)}:${stamp.slice(13, 15)}`;
}

export function backupListScreen(kind, { items = [], problems = [], page = 0 } = {}, note = '') {
  const size = 8;
  const pages = Math.max(1, Math.ceil(items.length / size));
  const current = Math.min(Math.max(0, page), pages - 1);
  const slice = items.slice(current * size, current * size + size);
  const lines = [`<b>Копии: ${escapeHtml(KIND_TITLE[kind])}</b>`, ''];
  if (!items.length) lines.push('Копий этого набора нет.');
  for (const item of slice) lines.push(`• <code>${escapeHtml(displayStamp(item.stamp))}</code> — ${escapeHtml(STORAGE_TITLE[item.storage])}`);
  if (problems.length) lines.push('', ...problems.map(item => escapeHtml(item)));
  if (note) lines.push('', escapeHtml(note));
  lines.push('', 'Выбранная копия вернётся в свой набор. Одноимённые файлы заменятся.', BLANK);
  const rows = slice.map(item => [
    `${displayStamp(item.stamp)} · ${STORAGE_TITLE[item.storage]}`,
    `settings:backup:pick:${KIND_CODE[kind]}:${STORAGE_CODE[item.storage]}:${item.stamp}`,
  ]);
  if (current > 0) rows.push(['« Новее', `settings:backup:list:${kind}:${current - 1}`]);
  if ((current + 1) * size < items.length) rows.push(['Старее »', `settings:backup:list:${kind}:${current + 1}`]);
  rows.push(['« Назад', `settings:backup:kind:${kind}`]);
  return { text: lines.join('\n'), keyboard: buttons(rows) };
}

export function backupPickScreen(kind, storage, stamp) {
  return {
    text: [
      `<b>Вернуть ${escapeHtml(KIND_TITLE[kind])}?</b>`,
      '',
      `Копия <code>${escapeHtml(displayStamp(stamp))}</code>, ${escapeHtml(STORAGE_TITLE[storage])}.`,
      'Файлы другого набора не трону. Одноимённые файлы заменятся, остальные останутся.',
      BLANK,
    ].join('\n'),
    keyboard: new InlineKeyboard()
      .text('Да, вернуть', `settings:backup:yes:${KIND_CODE[kind]}:${STORAGE_CODE[storage]}:${stamp}`)
      .text('« Нет', `settings:backup:list:${kind}:0`),
  };
}

export function decodeCopyChoice(kindCode, storageCode, stamp) {
  const kind = CODE_KIND[kindCode];
  const storage = CODE_STORAGE[storageCode];
  if (!kind || !storage || !/^\d{4}-\d{2}-\d{2}T\d{6}Z$/.test(stamp)) return null;
  return { kind, storage, stamp };
}

export function backupDestinationScreen(status) {
  return {
    text: [
      '<b>Куда сохранять</b>',
      '',
      'Доступны два способа: локальный каталог и своё облако.',
      `Сейчас: ${where(status)}`,
      '',
      'Другие хранилища подключаются отдельно и в этом списке не появляются.',
      BLANK,
    ].join('\n'),
    keyboard: buttons([
      ['💾 Локально', 'settings:backup:dest:local'],
      ['☁️ Своё облако', 'settings:backup:cloud'],
      ['« Назад', 'settings:backup'],
    ]),
  };
}

export function backupCloudScreen(status) {
  const rows = [];
  rows.push(status.yandex
    ? ['Сохранять на Яндекс.Диск', 'settings:backup:cloud:yandex']
    : ['Подключить Яндекс.Диск', 'settings:backup:cloud:yandex:token']);
  if (status.yandex) {
    rows.push(['Заменить токен Яндекс.Диска', 'settings:backup:cloud:yandex:token']);
    rows.push(['Забыть Яндекс.Диск', 'settings:backup:cloud:yandex:forget']);
  }
  rows.push(status.gdrive
    ? ['Сохранять на Google Drive', 'settings:backup:cloud:gdrive']
    : ['Подключить Google Drive', 'settings:backup:cloud:gdrive:token']);
  if (status.gdrive) {
    rows.push(['Заменить доступ Google Drive', 'settings:backup:cloud:gdrive:token']);
    rows.push(['Забыть Google Drive', 'settings:backup:cloud:gdrive:forget']);
  }
  rows.push(['« Назад', 'settings:backup:dest']);
  return {
    text: [
      '<b>Своё облако</b>',
      '',
      `Яндекс.Диск: <b>${status.yandex ? 'подключён' : 'не подключён'}</b>`,
      `Google Drive: <b>${status.gdrive ? 'подключён' : 'не подключён'}</b>`,
      '',
      'Ключи вводятся здесь и дальше в чат не выводятся. На Диске у каждого набора своя папка.',
      BLANK,
    ].join('\n'),
    keyboard: buttons(rows),
  };
}

export function backupYandexPrompt() {
  return {
    text: `<b>Токен Яндекс.Диска</b>

Пришли OAuth-токен одним сообщением.
Получить его можно в полигоне Диска: https://yandex.ru/dev/disk/poligon/
Токен записывается в настройки бота и в чат больше не выводится.
${BLANK}`,
    keyboard: new InlineKeyboard().text('« Назад', 'settings:backup:cloud'),
  };
}

export function backupGdrivePrompt() {
  return {
    text: `<b>Доступ Google Drive</b>

Пришли три строки:
<code>client id</code>
<code>client secret</code>
<code>refresh token</code>

Это данные твоего OAuth-клиента. В чат я их больше не выведу.
${BLANK}`,
    keyboard: new InlineKeyboard().text('« Назад', 'settings:backup:cloud'),
  };
}

export function backupBusy(text) {
  return { text, keyboard: new InlineKeyboard() };
}

export function backupProgress(kind) {
  return backupBusy(`Снимаю копию: ${escapeHtml(KIND_TITLE[kind])}…`);
}
