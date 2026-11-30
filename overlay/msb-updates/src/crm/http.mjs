// HTTP CRM. Вход: cookie сессии и записи клиентов Установщика.
// Выход: HTML. Чужой путь не обрабатывает.
// Токены площадки в страницу не попадают. Проверка: tests/crm.test.mjs.

import { createSessionStore } from './session.mjs';
import { createCrmUsers } from './users.mjs';
import { renderBackupConfirm, renderBackupList, renderBackups, renderService } from './maintenance.mjs';
import { publicCard, renderCard, renderClient, renderList, renderLogin, renderTicket, renderUsers } from './render.mjs';
import { readBody } from '../util.mjs';
import { randomUUID } from 'node:crypto';

function sendHtml(res, status, html, headers = {}) {
  const payload = Buffer.from(html);
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': payload.length,
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

async function readForm(req) {
  const raw = await readBody(req);
  return new URLSearchParams(raw.toString('utf8'));
}

function replyError(code) {
  if (code === 'REVISION_CONFLICT') return 'Обращение изменилось. Обновите страницу.';
  if (code === 'IDEMPOTENCY_CONFLICT') return 'Этот ответ уже отправлялся с другим текстом.';
  if (code === 'PREVIOUS_UNRESOLVED') return 'Прошлая отправка не подтверждена.';
  if (code === 'ticket_closed') return 'Обращение закрыто.';
  if (code === 'empty_text') return 'Напишите текст ответа.';
  return 'Ответ не поставлен в очередь.';
}

const COPY_KINDS = new Set(['projects', 'workspace', 'bot']);
const COPY_STORAGES = new Set(['local', 'yandex', 'gdrive']);
const COPY_STAMP = /^\d{4}-\d{2}-\d{2}T\d{6}Z$/;

function sees(session, ids) {
  if (session.role === 'admin') return true;
  return Array.isArray(ids) && ids.includes(session.userId);
}

function userError(code) {
  if (code === 'bad_login') return 'Логин: латиница, цифры, точка, _ и -, от 2 до 32 знаков.';
  if (code === 'short_password') return 'Пароль короче 8 символов.';
  if (code === 'login_taken') return 'Такой логин уже есть.';
  return 'Пользователь не сохранён.';
}

export function createCrm(ctx) {
  const sessions = createSessionStore();
  const users = ctx.crmUsers || createCrmUsers(ctx.config.dataDir);
  const secure = String(ctx.config.baseUrl || '').startsWith('https://');

  async function openUsers() {
    const ready = await users.ensureAdmin({ login: ctx.config.crmLogin, password: ctx.config.crmPassword });
    return ready.length > 0;
  }

  async function ticketVisible(session, ticket) {
    if (!ticket) return false;
    if (session.role === 'admin') return true;
    if (ticket.installation_id && ctx.clients.getInstallation) {
      const installation = await ctx.clients.getInstallation(ticket.installation_id);
      if (sees(session, installation?.crm_user_ids)) return true;
    }
    if (ticket.tg_user_id && ctx.clients.getClient) {
      const client = await ctx.clients.getClient(ticket.tg_user_id);
      if (sees(session, client?.crm_user_ids)) return true;
    }
    return false;
  }

  async function copiesAllowed(installation) {
    if (!ctx.access) return true;
    const decision = await ctx.access.allow(installation, 'backup');
    return decision.allowed;
  }

  async function maintenancePage(req, res, url, section, installation, card, session) {
    const id = encodeURIComponent(card.id);
    const back = `/crm/installations/${id}/${section}`;
    if (!ctx.ops) {
      const error = 'Связь с установкой не настроена.';
      const html = section === 'service'
        ? renderService({ installation: card, csrf: session.csrf, error })
        : renderBackups({ installation: card, csrf: session.csrf, error, locked: true });
      sendHtml(res, 200, html);
      return true;
    }
    if (!card.host) {
      const error = 'У сервера ещё нет адреса.';
      const html = section === 'service'
        ? renderService({ installation: card, csrf: session.csrf, error })
        : renderBackups({ installation: card, csrf: session.csrf, error, locked: true });
      sendHtml(res, 200, html);
      return true;
    }
    if (section === 'service') {
      if (req.method === 'POST') {
        const form = await readForm(req);
        if (form.get('csrf') !== session.csrf || form.get('action') !== 'restart') {
          sendHtml(res, 403, renderLogin({ error: 'Сессия не подтверждена.' }));
          return true;
        }
        try {
          await ctx.ops.restart(installation);
        } catch (err) {
          const units = await ctx.ops.units(installation).catch(() => []);
          sendHtml(res, 400, renderService({ installation: card, csrf: session.csrf, units, error: err.message }));
          return true;
        }
        res.writeHead(303, { location: back });
        res.end();
        return true;
      }
      if (req.method !== 'GET') return false;
      const units = await ctx.ops.units(installation).catch((err) => ({ error: err.message }));
      let status = null;
      let error = Array.isArray(units) ? '' : units.error;
      const allowed = await copiesAllowed(installation);
      if (allowed) {
        try { status = await ctx.ops.status(installation); } catch (err) { error = error || err.message; }
      }
      sendHtml(res, 200, renderService({
        installation: card,
        csrf: session.csrf,
        units: Array.isArray(units) ? units : [],
        status,
        error: allowed ? error : 'Доступ к копиям закрыт.',
      }));
      return true;
    }
    const allowed = await copiesAllowed(installation);
    if (!allowed) {
      sendHtml(res, 403, renderBackups({ installation: card, csrf: session.csrf, error: 'Доступ к копиям закрыт.', locked: true }));
      return true;
    }
    const kind = url.searchParams.get('kind') || '';
    const storage = url.searchParams.get('storage') || '';
    const stamp = url.searchParams.get('stamp') || '';
    if (req.method === 'GET' && COPY_KINDS.has(kind) && COPY_STORAGES.has(storage) && COPY_STAMP.test(stamp)) {
      sendHtml(res, 200, renderBackupConfirm({ installation: card, csrf: session.csrf, kind, storage, stamp }));
      return true;
    }
    if (req.method === 'GET' && COPY_KINDS.has(kind)) {
      let listed = { items: [], problems: [] };
      let error = '';
      try { listed = await ctx.ops.list(installation, kind); } catch (err) { error = err.message; }
      const pageNo = Number(url.searchParams.get('page') || 0);
      sendHtml(res, error ? 400 : 200, renderBackupList({
        installation: card,
        csrf: session.csrf,
        kind,
        items: listed.items || [],
        problems: listed.problems || [],
        pageNo: Number.isInteger(pageNo) ? pageNo : 0,
        error,
      }));
      return true;
    }
    if (req.method === 'POST') {
      const form = await readForm(req);
      if (form.get('csrf') !== session.csrf) {
        sendHtml(res, 403, renderLogin({ error: 'Сессия не подтверждена.' }));
        return true;
      }
      const action = form.get('action') || '';
      const formKind = form.get('kind') || '';
      try {
        if (action === 'run') await ctx.ops.runBackup(installation, formKind);
        else if (action === 'select') await ctx.ops.select(installation, form.get('storage') || '');
        else if (action === 'forget') await ctx.ops.forget(installation, form.get('storage') || '');
        else if (action === 'save-yandex') await ctx.ops.saveYandex(installation, form.get('token') || '');
        else if (action === 'save-gdrive') {
          await ctx.ops.saveGdrive(installation, [form.get('client_id'), form.get('client_secret'), form.get('refresh_token')].join('\n'));
        } else if (action === 'restore') {
          await ctx.ops.restore(installation, {
            kind: formKind,
            storage: form.get('storage') || '',
            stamp: form.get('stamp') || '',
          });
        } else throw Object.assign(new Error('Некорректный параметр'), { code: 'bad_arg' });
      } catch (err) {
        const status = await ctx.ops.status(installation).catch(() => null);
        sendHtml(res, 400, renderBackups({
          installation: card,
          csrf: session.csrf,
          status,
          error: err.message,
        }));
        return true;
      }
      const location = action === 'run' || action === 'restore' ? `${back}?kind=${encodeURIComponent(formKind)}` : back;
      res.writeHead(303, { location });
      res.end();
      return true;
    }
    if (req.method !== 'GET') return false;
    let status = null;
    let error = '';
    try { status = await ctx.ops.status(installation); } catch (err) { error = err.message; }
    sendHtml(res, error && !status ? 400 : 200, renderBackups({ installation: card, csrf: session.csrf, status, error }));
    return true;
  }

  async function handle(req, res, url) {
    if (!url.pathname.startsWith('/crm')) return false;
    if (!(await openUsers())) {
      sendHtml(res, 404, renderLogin({ error: 'CRM выключена.' }));
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/crm/login') {
      const form = await readForm(req);
      const user = await users.authenticate(form.get('login') || '', form.get('password') || '');
      if (!user) {
        sendHtml(res, 401, renderLogin({ error: 'Логин или пароль не подошёл.' }));
        return true;
      }
      const session = sessions.issue(user);
      res.setHeader('Set-Cookie', sessions.cookie(session.id, { secure }));
      res.writeHead(303, { location: '/crm' });
      res.end();
      return true;
    }
    const session = sessions.get(req);
    if (req.method === 'POST' && url.pathname === '/crm/logout') {
      const form = await readForm(req);
      if (!session || form.get('csrf') !== session.csrf) {
        sendHtml(res, 403, renderLogin({ error: 'Сессия не подтверждена.' }));
        return true;
      }
      sessions.revoke(req);
      res.setHeader('Set-Cookie', sessions.cookie('', { secure, maxAge: 0 }));
      res.writeHead(303, { location: '/crm' });
      res.end();
      return true;
    }
    if (!session) {
      sendHtml(res, 200, renderLogin());
      return true;
    }
    if (session.role === 'admin' && url.pathname === '/crm/users') {
      if (req.method === 'POST') {
        const form = await readForm(req);
        if (form.get('csrf') !== session.csrf) {
          sendHtml(res, 403, renderLogin({ error: 'Сессия не подтверждена.' }));
          return true;
        }
        try {
          await users.create({
            login: form.get('login') || '',
            password: form.get('password') || '',
            name: form.get('name') || '',
            role: form.get('role') === 'admin' ? 'admin' : 'member',
          });
        } catch (err) {
          sendHtml(res, 400, renderUsers({ users: await users.list(), csrf: session.csrf, error: userError(err.code) }));
          return true;
        }
        res.writeHead(303, { location: '/crm/users' });
        res.end();
        return true;
      }
      if (req.method === 'GET') {
        sendHtml(res, 200, renderUsers({ users: await users.list(), csrf: session.csrf }));
        return true;
      }
    }
    const clientMatch = url.pathname.match(/^\/crm\/clients\/(\d+)(?:\/(members))?$/);
    if (clientMatch) {
      const client = await ctx.clients.getClient(Number(clientMatch[1]));
      if (!client || !sees(session, client.crm_user_ids)) {
        sendHtml(res, 404, renderLogin({ error: 'Клиент не найден.' }));
        return true;
      }
      if (req.method === 'POST' && clientMatch[2] === 'members') {
        if (session.role !== 'admin') {
          sendHtml(res, 403, renderLogin({ error: 'Сессия не подтверждена.' }));
          return true;
        }
        const form = await readForm(req);
        if (form.get('csrf') !== session.csrf) {
          sendHtml(res, 403, renderLogin({ error: 'Сессия не подтверждена.' }));
          return true;
        }
        const known = new Set((await users.list()).map((item) => item.id));
        const picked = form.getAll('user_id').filter((item) => known.has(item));
        await ctx.clients.setClientMembers(client.tg_user_id, picked);
        res.writeHead(303, { location: `/crm/clients/${client.tg_user_id}` });
        res.end();
        return true;
      }
      if (req.method === 'GET' && !clientMatch[2]) {
        sendHtml(res, 200, renderClient({
          client,
          users: session.role === 'admin' ? await users.list() : null,
          csrf: session.csrf,
        }));
        return true;
      }
    }
    const ticketMatch = url.pathname.match(/^\/crm\/tickets\/([^/]+)(?:\/(reply|close))?$/);
    if (ticketMatch && ctx.tickets) {
      const ticketId = decodeURIComponent(ticketMatch[1]);
      if (req.method === 'POST' && ticketMatch[2]) {
        const current = await ctx.tickets.get(ticketId);
        if (!current || !(await ticketVisible(session, current))) {
          sendHtml(res, 404, renderLogin({ error: 'Обращение не найдено.' }));
          return true;
        }
        const form = await readForm(req);
        if (form.get('csrf') !== session.csrf) {
          sendHtml(res, 403, renderLogin({ error: 'Сессия не подтверждена.' }));
          return true;
        }
        try {
          if (ticketMatch[2] === 'close') await ctx.tickets.close(ticketId);
          else {
            await ctx.tickets.reply({
              ticketId,
              operationId: form.get('operation_id') || '',
              text: form.get('text') || '',
              expectedRevision: form.get('expected_revision'),
            });
          }
        } catch (err) {
          const ticket = await ctx.tickets.get(ticketId);
          if (!ticket) {
            sendHtml(res, 404, renderLogin({ error: 'Обращение не найдено.' }));
            return true;
          }
          sendHtml(res, err.code === 'REVISION_CONFLICT' ? 409 : 400, renderTicket({
            ticket,
            csrf: session.csrf,
            operationId: randomUUID(),
            error: replyError(err.code),
          }));
          return true;
        }
        res.writeHead(303, { location: `/crm/tickets/${encodeURIComponent(ticketId)}` });
        res.end();
        return true;
      }
      if (req.method === 'GET' && !ticketMatch[2]) {
        const ticket = await ctx.tickets.get(ticketId);
        if (!ticket || !(await ticketVisible(session, ticket))) {
          sendHtml(res, 404, renderLogin({ error: 'Обращение не найдено.' }));
          return true;
        }
        sendHtml(res, 200, renderTicket({ ticket, csrf: session.csrf, operationId: randomUUID() }));
        return true;
      }
    }
    const cardMatch = url.pathname.match(/^\/crm\/installations\/([^/]+)(?:\/(restore|service|backups|members))?$/);
    if (cardMatch) {
      const installationId = decodeURIComponent(cardMatch[1]);
      const installation = await ctx.clients.getInstallation(installationId);
      const card = publicCard(installation);
      if (!card || !sees(session, installation.crm_user_ids)) {
        sendHtml(res, 404, renderLogin({ error: 'Установка не найдена.' }));
        return true;
      }
      if (req.method === 'POST' && url.pathname.endsWith('/members')) {
        if (session.role !== 'admin') {
          sendHtml(res, 403, renderLogin({ error: 'Сессия не подтверждена.' }));
          return true;
        }
        const form = await readForm(req);
        if (form.get('csrf') !== session.csrf) {
          sendHtml(res, 403, renderLogin({ error: 'Сессия не подтверждена.' }));
          return true;
        }
        const known = new Set((await users.list()).map((item) => item.id));
        await ctx.clients.updateInstallation(card.id, {
          crm_user_ids: form.getAll('user_id').filter((item) => known.has(item)),
        });
        res.writeHead(303, { location: `/crm/installations/${encodeURIComponent(card.id)}` });
        res.end();
        return true;
      }
      if (cardMatch[2] === 'service' || cardMatch[2] === 'backups') {
        const done = await maintenancePage(req, res, url, cardMatch[2], installation, card, session);
        if (done) return true;
      }
      if (req.method === 'POST' && cardMatch[2] === 'restore') {
        const form = await readForm(req);
        if (form.get('csrf') !== session.csrf || !ctx.backups) {
          sendHtml(res, 403, renderLogin({ error: 'Сессия не подтверждена.' }));
          return true;
        }
        try {
          await ctx.backups.requestRestore(card.id);
        } catch (err) {
          if (err.code !== 'no_backup') throw err;
          sendHtml(res, 400, renderCard({
            installation: card,
            csrf: session.csrf,
            backup: null,
            error: 'Копии ещё нет.',
          }));
          return true;
        }
        res.writeHead(303, { location: `/crm/installations/${encodeURIComponent(card.id)}` });
        res.end();
        return true;
      }
      if (req.method === 'GET' && !cardMatch[2]) {
        const backup = ctx.backups ? await ctx.backups.get(card.id) : undefined;
        const sub = ctx.jobs ? await ctx.jobs.subscription(card.id) : null;
        card.tariff_id = sub?.tariff_id || '';
        card.period_end = sub?.period_end || '';
        sendHtml(res, 200, renderCard({
          installation: card,
          csrf: session.csrf,
          backup,
          users: session.role === 'admin' ? await users.list() : null,
        }));
        return true;
      }
    }
    if (req.method === 'GET' && url.pathname === '/crm') {
      const stored = (await ctx.clients.listInstallations()).filter((item) => sees(session, item.crm_user_ids));
      const installations = stored.map(publicCard);
      const servers = stored.filter((item) => item.host || item.provider_server_id).map(publicCard);
      const clients = (ctx.clients.listClients ? await ctx.clients.listClients() : [])
        .filter((item) => sees(session, item.crm_user_ids));
      const open = ctx.tickets ? await ctx.tickets.listOpen() : null;
      const tickets = open ? (await Promise.all(open.map(async (ticket) => (await ticketVisible(session, ticket) ? ticket : null)))).filter(Boolean) : null;
      sendHtml(res, 200, renderList({
        clients, servers, installations, csrf: session.csrf, tickets, admin: session.role === 'admin',
      }));
      return true;
    }
    sendHtml(res, 404, renderLogin({ error: 'Страница не найдена.' }));
    return true;
  }

  return handle;
}
