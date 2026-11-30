/**
 * Страницы обслуживания и копий в CRM. Тексты совпадают с сервисным меню бота.
 * Вход: карточка установки и ответ удалённой команды. Выход: HTML.
 * Секреты сюда не передаются. Проверка: tests/installation-ops.test.mjs.
 */

const TITLES = { projects: 'Проекты', workspace: 'Workspace', bot: 'Параметры ботов' };
const STORAGE = { local: 'локально', yandex: 'Яндекс.Диск', gdrive: 'Google Drive' };

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function page(title, body) {
  return `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <style>
    body { font-family: sans-serif; margin: 2rem auto; max-width: 42rem; line-height: 1.4; }
    form { display: grid; gap: 0.75rem; margin: 0.75rem 0; }
    input, button, textarea { font: inherit; }
    .err { color: #8a1f1f; }
    li { margin: 0.4rem 0; }
  </style>
</head>
<body>
${body}
</body>
</html>`;
}

function hidden(csrf) {
  return `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">`;
}

function where(status) {
  if (status?.destination === 'yandex') return 'своё облако: Яндекс.Диск';
  if (status?.destination === 'gdrive') return 'своё облако: Google Drive';
  return 'локально';
}

export function displayStamp(stamp) {
  return `${stamp.slice(0, 10)} ${stamp.slice(11, 13)}:${stamp.slice(13, 15)}`;
}

export function renderService({ installation, csrf, units = [], status = null, error = '', note = '' }) {
  const id = encodeURIComponent(installation.id);
  const rows = units.length
    ? `<ul>${units.map((item) => `<li><code>${escapeHtml(item.unit)}</code> — ${escapeHtml(item.active || item.sub || '')}</li>`).join('')}</ul>`
    : '<p>Службы ботов не найдены.</p>';
  const latest = status ? ['projects', 'workspace', 'bot'].map((kind) => {
    const stamp = status.latest?.[kind];
    return `<li>${TITLES[kind]}: ${stamp ? `<code>${escapeHtml(stamp)}</code>` : 'локальной копии нет'}</li>`;
  }).join('') : '';
  const copies = status
    ? `<p>Сейчас копии идут: ${escapeHtml(where(status))}.</p><ul>${latest}</ul>`
    : '';
  const message = error ? `<p class="err">${escapeHtml(error)}</p>` : (note ? `<p>${escapeHtml(note)}</p>` : '');
  return page('Обслуживание', `<p><a href="/crm/installations/${id}">К карточке</a></p>
<h1>Обслуживание</h1>
<p>Перезапуск нужен после обновления кода. Активный ход будет прерван.</p>
${rows}
<form method="post" action="/crm/installations/${id}/service">
  ${hidden(csrf)}
  <input type="hidden" name="action" value="restart">
  <button type="submit">Перезапустить бота</button>
</form>
<h2>Резервные копии</h2>
<p>Три отдельных набора. Код бота и системные службы сюда не входят.</p>
${copies}
${message}
<p><a href="/crm/installations/${id}/backups">Управлять копиями</a></p>`);
}

export function renderBackups({ installation, csrf, status, error = '', note = '', locked = false }) {
  const id = encodeURIComponent(installation.id);
  if (locked) {
    return page('Резервные копии', `<p><a href="/crm/installations/${id}">К карточке</a></p>
<h1>Резервные копии</h1>
<p class="err">${escapeHtml(error || 'Доступ к копиям закрыт.')}</p>`);
  }
  const message = error ? `<p class="err">${escapeHtml(error)}</p>` : (note ? `<p>${escapeHtml(note)}</p>` : '');
  const kinds = ['projects', 'workspace', 'bot'].map((kind) => {
    const stamp = status?.latest?.[kind];
    return `<li>${TITLES[kind]}: ${stamp ? `<code>${escapeHtml(stamp)}</code>` : 'локальной копии нет'}
      <form method="post" action="/crm/installations/${id}/backups">
        ${hidden(csrf)}
        <input type="hidden" name="action" value="run">
        <input type="hidden" name="kind" value="${kind}">
        <button type="submit">Сделать копию</button>
      </form>
      <a href="/crm/installations/${id}/backups?kind=${kind}">Список копий</a>
    </li>`;
  }).join('');
  const cloud = status ? `<p>Яндекс.Диск: <b>${status.yandex ? 'подключён' : 'не подключён'}</b>. Google Drive: <b>${status.gdrive ? 'подключён' : 'не подключён'}</b>.</p>
<form method="post" action="/crm/installations/${id}/backups">
  ${hidden(csrf)}
  <input type="hidden" name="action" value="select">
  <input type="hidden" name="storage" value="local">
  <button type="submit">Сохранять локально</button>
</form>
${status.yandex ? `<form method="post" action="/crm/installations/${id}/backups">${hidden(csrf)}<input type="hidden" name="action" value="select"><input type="hidden" name="storage" value="yandex"><button type="submit">Сохранять на Яндекс.Диск</button></form>
<form method="post" action="/crm/installations/${id}/backups">${hidden(csrf)}<input type="hidden" name="action" value="forget"><input type="hidden" name="storage" value="yandex"><button type="submit">Забыть Яндекс.Диск</button></form>` : `<form method="post" action="/crm/installations/${id}/backups">${hidden(csrf)}<input type="hidden" name="action" value="save-yandex"><label>Токен Яндекс.Диска <input name="token" type="password" autocomplete="off" required></label><button type="submit">Подключить Яндекс.Диск</button></form>`}
${status.gdrive ? `<form method="post" action="/crm/installations/${id}/backups">${hidden(csrf)}<input type="hidden" name="action" value="select"><input type="hidden" name="storage" value="gdrive"><button type="submit">Сохранять на Google Drive</button></form>
<form method="post" action="/crm/installations/${id}/backups">${hidden(csrf)}<input type="hidden" name="action" value="forget"><input type="hidden" name="storage" value="gdrive"><button type="submit">Забыть Google Drive</button></form>` : `<form method="post" action="/crm/installations/${id}/backups">${hidden(csrf)}<input type="hidden" name="action" value="save-gdrive"><label>client id <input name="client_id" autocomplete="off" required></label><label>client secret <input name="client_secret" type="password" autocomplete="off" required></label><label>refresh token <input name="refresh_token" type="password" autocomplete="off" required></label><button type="submit">Подключить Google Drive</button></form>`}` : '';
  return page('Резервные копии', `<p><a href="/crm/installations/${id}/service">К обслуживанию</a></p>
<h1>Резервные копии</h1>
<p>Сейчас копии идут: ${escapeHtml(where(status))}. Ключи записываются на установку. Портал их не хранит и архив не принимает.</p>
${message}
<ul>${kinds}</ul>
<h2>Куда сохранять</h2>
${cloud}`);
}

export function renderBackupList({ installation, csrf, kind, items = [], problems = [], pageNo = 0, error = '' }) {
  const id = encodeURIComponent(installation.id);
  const size = 8;
  const current = Math.max(0, pageNo);
  const slice = items.slice(current * size, current * size + size);
  const lines = slice.map((item) => `<li><code>${escapeHtml(displayStamp(item.stamp))}</code> — ${escapeHtml(STORAGE[item.storage] || item.storage)}
    <a href="/crm/installations/${id}/backups?kind=${encodeURIComponent(kind)}&storage=${encodeURIComponent(item.storage)}&stamp=${encodeURIComponent(item.stamp)}">Вернуть</a></li>`).join('') || '<li>Копий этого набора нет.</li>';
  const newer = current > 0 ? `<a href="/crm/installations/${id}/backups?kind=${encodeURIComponent(kind)}&page=${current - 1}">Новее</a>` : '';
  const older = (current + 1) * size < items.length ? `<a href="/crm/installations/${id}/backups?kind=${encodeURIComponent(kind)}&page=${current + 1}">Старее</a>` : '';
  const problemsHtml = problems.length ? `<ul>${problems.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>` : '';
  const message = error ? `<p class="err">${escapeHtml(error)}</p>` : '';
  return page('Список копий', `<p><a href="/crm/installations/${id}/backups">К копиям</a></p>
<h1>Копии: ${escapeHtml(TITLES[kind] || kind)}</h1>
<p>Выбранная копия вернётся в свой набор. Одноимённые файлы заменятся, остальные останутся.</p>
${message}
${problemsHtml}
<ul>${lines}</ul>
<p>${newer} ${older}</p>`);
}

export function renderBackupConfirm({ installation, csrf, kind, storage, stamp }) {
  const id = encodeURIComponent(installation.id);
  return page('Вернуть копию', `<p><a href="/crm/installations/${id}/backups?kind=${encodeURIComponent(kind)}">« Нет</a></p>
<h1>Вернуть ${escapeHtml(TITLES[kind] || kind)}?</h1>
<p>Копия <code>${escapeHtml(displayStamp(stamp))}</code>, ${escapeHtml(STORAGE[storage] || storage)}. Файлы другого набора не трону.</p>
<form method="post" action="/crm/installations/${id}/backups">
  ${hidden(csrf)}
  <input type="hidden" name="action" value="restore">
  <input type="hidden" name="kind" value="${escapeHtml(kind)}">
  <input type="hidden" name="storage" value="${escapeHtml(storage)}">
  <input type="hidden" name="stamp" value="${escapeHtml(stamp)}">
  <button type="submit">Да, вернуть</button>
</form>`);
}
