// Страницы CRM: вход, список установок, карточка владельца.
// Вход: записи Установщика без токенов площадки. Выход: HTML.
// Переписка на этом шаге пустая. Проверка: tests/crm.test.mjs.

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
    form { display: grid; gap: 0.75rem; }
    input, button { font: inherit; }
    .err { color: #8a1f1f; }
    li { margin: 0.4rem 0; }
  </style>
</head>
<body>
${body}
</body>
</html>`;
}

export function renderLogin({ error = '' } = {}) {
  const message = error ? `<p class="err">${escapeHtml(error)}</p>` : '';
  return page('Вход', `${message}
<form method="post" action="/crm/login">
  <label>Логин <input name="login" autocomplete="username" required></label>
  <label>Пароль <input type="password" name="password" autocomplete="current-password" required></label>
  <button type="submit">Войти</button>
</form>`);
}

export function accessLabel(ids) {
  const count = Array.isArray(ids) ? ids.length : 0;
  if (count === 0) return 'не назначена';
  if (count === 1) return 'индивидуальная';
  return 'совместная';
}

function memberForm({ action, csrf, users, selected }) {
  const picked = new Set(selected || []);
  const boxes = users.map((user) => `<label><input type="checkbox" name="user_id" value="${escapeHtml(user.id)}"${picked.has(user.id) ? ' checked' : ''}> ${escapeHtml(user.name)} (${escapeHtml(user.login)})</label>`).join('');
  return `<form method="post" action="${action}">
  <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
  ${boxes || '<p>Пользователей CRM пока нет.</p>'}
  <button type="submit">Сохранить доступ</button>
</form>`;
}

function ownerLine(item) {
  const name = item.owner_name || 'без имени';
  const user = item.owner_username ? `@${item.owner_username}` : '';
  return [name, user, item.owner_tg_user_id].filter(Boolean).join(' ');
}

function ticketLine(ticket) {
  const who = ticket.tg_user_id || 'без id';
  const preview = ticket.preview ? ` — ${ticket.preview}` : '';
  return `${who}${preview}`;
}

function clientLine(item) {
  const name = item.name || 'без имени';
  const user = item.username ? `@${item.username}` : '';
  return [name, user, item.tg_user_id].filter(Boolean).join(' ');
}

function section(title, rows, empty) {
  const body = rows.length ? `<ul>${rows.join('')}</ul>` : `<p>${empty}</p>`;
  return `<h2>${title}</h2>${body}`;
}

export function renderList({ clients = [], servers = [], installations, csrf, tickets = null, admin = false }) {
  const people = section(
    'Клиенты',
    clients.map((item) => `<li><a href="/crm/clients/${escapeHtml(item.tg_user_id)}">${escapeHtml(clientLine(item))}</a> — ${escapeHtml(accessLabel(item.crm_user_ids))}</li>`),
    'Клиентов пока нет.',
  );
  const machines = section(
    'Серверы',
    servers.map((item) => `<li><a href="/crm/installations/${escapeHtml(item.id)}">${escapeHtml(item.host || item.name || item.id)}</a> — ${escapeHtml(item.provider || 'без площадки')} — ${escapeHtml(item.ssh_user || '')}</li>`),
    'Серверов пока нет.',
  );
  const items = section(
    'Установки',
    installations.map((item) => `<li><a href="/crm/installations/${escapeHtml(item.id)}">${escapeHtml(ownerLine(item))}</a> — ${escapeHtml(item.host || 'без адреса')} — ${escapeHtml(item.status)} — ${escapeHtml(accessLabel(item.crm_user_ids))}</li>`),
    'Установок пока нет.',
  );
  const queue = tickets == null
    ? ''
    : `<h2>Обращения</h2>${tickets.length
      ? `<ul>${tickets.map((ticket) => `<li><a href="/crm/tickets/${escapeHtml(ticket.id)}">${escapeHtml(ticketLine(ticket))}</a></li>`).join('')}</ul>`
      : '<p>Открытых обращений нет.</p>'}`;
  const usersLink = admin ? '<p><a href="/crm/users">Пользователи</a></p>' : '';
  return page('Установки', `<h1>Клиенты и установки</h1>
${usersLink}
${people}
${machines}
${items}
${queue}
<form method="post" action="/crm/logout">
  <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
  <button type="submit">Выйти</button>
</form>`);
}

export function renderUsers({ users, csrf, error = '' }) {
  const message = error ? `<p class="err">${escapeHtml(error)}</p>` : '';
  const rows = users.map((user) => `<li>${escapeHtml(user.name)} — ${escapeHtml(user.login)} — ${user.role === 'admin' ? 'администратор' : 'пользователь'}</li>`).join('');
  return page('Пользователи', `<p><a href="/crm">К списку</a></p>
<h1>Пользователи CRM</h1>
${message}
<ul>${rows}</ul>
<form method="post" action="/crm/users">
  <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
  <label>Логин <input name="login" required></label>
  <label>Имя <input name="name"></label>
  <label>Пароль <input type="password" name="password" autocomplete="new-password" required></label>
  <label>Роль <select name="role"><option value="member">пользователь</option><option value="admin">администратор</option></select></label>
  <button type="submit">Добавить</button>
</form>`);
}

export function renderClient({ client, users, csrf, error = '' }) {
  const message = error ? `<p class="err">${escapeHtml(error)}</p>` : '';
  return page('Клиент', `<p><a href="/crm">К списку</a></p>
<h1>${escapeHtml(clientLine(client))}</h1>
<p>Доступ: ${escapeHtml(accessLabel(client.crm_user_ids))}. Один пользователь работает один, несколько — вместе.</p>
${message}
${users ? memberForm({ action: `/crm/clients/${encodeURIComponent(client.tg_user_id)}/members`, csrf, users, selected: client.crm_user_ids }) : ''}`);
}

export function renderCard({ installation, csrf, backup, error = '', users = null }) {
  const rows = [
    ['Владелец', ownerLine(installation)],
    ['Установка', installation.id],
    ['Адрес', installation.host ? `${installation.host}:${installation.port || 22}` : 'без адреса'],
    ['Вход', installation.ssh_user || ''],
    ['Статус', installation.status],
    ['Ошибка', installation.error || ''],
    ['Откуда', installation.origin || ''],
    ['Площадка', [installation.provider, installation.provider_server_id].filter(Boolean).join(' ') || ''],
    ['Тариф', installation.tariff_id ? `${installation.tariff_id}${installation.period_end ? ` до ${installation.period_end}` : ''}` : 'не включён'],
  ];
  const table = rows.map(([label, value]) => `<p><b>${escapeHtml(label)}.</b> ${escapeHtml(value)}</p>`).join('');
  let copies = '';
  if (backup !== undefined) {
    copies = backup
      ? `<h2>Копии</h2>
<p>Расписание: ${escapeHtml(backup.schedule || 'не задано')}. Последняя: ${escapeHtml(backup.last_success_at || 'нет')}. Объект: ${escapeHtml(backup.object_ref || 'нет')}.</p>
${backup.restore_requested_at
    ? `<p>Восстановление запрошено.</p>`
    : `<form method="post" action="/crm/installations/${escapeHtml(installation.id)}/restore">
  <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
  <button type="submit">Запросить восстановление</button>
</form>`}`
      : '<h2>Копии</h2><p>Копий пока нет.</p>';
  }
  const message = error ? `<p class="err">${escapeHtml(error)}</p>` : '';
  return page('Карточка', `<p><a href="/crm">К списку</a></p>
<h1>${escapeHtml(ownerLine(installation))}</h1>
${table}
<p>Доступ: ${escapeHtml(accessLabel(installation.crm_user_ids))}.</p>
${users ? memberForm({ action: `/crm/installations/${encodeURIComponent(installation.id)}/members`, csrf, users, selected: installation.crm_user_ids }) : ''}
<p><a href="/crm/installations/${encodeURIComponent(installation.id)}/service">Обслуживание</a> · <a href="/crm/installations/${encodeURIComponent(installation.id)}/backups">Резервные копии</a></p>
<h2>Переписка</h2>
<p>Переписки пока нет.</p>
${copies}
${message}
<form method="post" action="/crm/logout">
  <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
  <button type="submit">Выйти</button>
</form>`);
}

export function renderTicket({ ticket, csrf, operationId, error = '' }) {
  const messages = (ticket.messages || []).map((item) => {
    const who = item.direction === 'out' ? 'Оператор' : 'Человек';
    return `<p><b>${who}.</b> ${escapeHtml(item.body)}</p>`;
  }).join('') || '<p>Сообщений пока нет.</p>';
  const delivery = (ticket.outbox || []).map((item) => `<li>${escapeHtml(item.status)}: ${escapeHtml(item.payload?.text || '')}</li>`).join('');
  const queue = delivery ? `<h2>Очередь</h2><ul>${delivery}</ul>` : '';
  const message = error ? `<p class="err">${escapeHtml(error)}</p>` : '';
  const reply = ticket.status === 'open' ? `<form method="post" action="/crm/tickets/${escapeHtml(ticket.id)}/reply">
  <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
  <input type="hidden" name="operation_id" value="${escapeHtml(operationId)}">
  <input type="hidden" name="expected_revision" value="${escapeHtml(ticket.case_revision)}">
  <label>Ответ <textarea name="text" maxlength="4000" required></textarea></label>
  <button type="submit">Отправить</button>
</form>
<form method="post" action="/crm/tickets/${escapeHtml(ticket.id)}/close">
  <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
  <button type="submit">Закрыть</button>
</form>` : '<p>Обращение закрыто.</p>';
  return page('Обращение', `<p><a href="/crm">К списку</a></p>
<h1>Обращение</h1>
<p>Статус: ${escapeHtml(ticket.status)}. Источник: ${escapeHtml(ticket.source)}.</p>
${messages}
${queue}
${message}
${reply}`);
}

export function publicCard(installation) {
  if (!installation) return null;
  return {
    id: installation.id,
    owner_tg_user_id: installation.owner_tg_user_id,
    owner_username: installation.owner_username,
    owner_name: installation.owner_name,
    origin: installation.origin,
    provider: installation.provider,
    host: installation.host,
    port: installation.port,
    ssh_user: installation.ssh_user,
    provider_server_id: installation.provider_server_id,
    name: installation.name,
    error: installation.error,
    status: installation.status,
    crm_user_ids: Array.isArray(installation.crm_user_ids) ? installation.crm_user_ids : [],
  };
}
