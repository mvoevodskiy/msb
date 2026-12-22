/** Клиенты и установки в CRM: список клиентов, карточка, архив, перенос, привязка сирот, «Закрыть без оплаты»,
 * «Проверить сервер», заметки и журнал постранично (docs/crm-clients-installations-scenarios.md, 7.2).
 * Архив — мягкое скрытие (archived_at/by/reason), ничего не удаляется. Предусловия архива проверяются здесь и в Портале.
 * Права (админ/оператор) — в register.mjs. Проверка: tests/customers.test.mjs. */
import { ARCHIVABLE, CLOSABLE, STAGE_LABEL, customerStage, displayStatus } from './portal-status.mjs';

const STATUS_RU = {
  active: 'Работает', ready: 'Готова', expired: 'Срок истёк', creating: 'Создаётся', awaiting_bot_token: 'Ждёт токен бота',
  awaiting_admin: 'Ждёт админа', awaiting_server: 'Ждёт сервер', no_auth: 'Нет авторизации агента', hoster_error: 'Ошибка хостера',
  paid: 'Оплачено', queued: 'В очереди', waiting: 'Ожидание', invited: 'Приглашён', awaiting_contact: 'Заполняет анкету',
  delete_queued: 'Удаление в очереди', server_off: 'Сервер выключен', suspended: 'Приостановлена',
};
const POOL_RU = { servers: 'сервер', bots: 'бот', models: 'ключ модели' };
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

function ruDate(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return String(iso || '');
  return new Date(t).toLocaleDateString('ru-RU', { timeZone: 'Europe/Moscow' });
}

const BLOCK = {
  status_live: (d) => 'Установка ещё работает (статус «' + (STATUS_RU[d] || d) + '»). Сначала удалите сервер или верните деньги.',
  close_first: () => 'Это неоплаченный заказ или лид: сначала «Закрыть без оплаты».',
  delete_pending: () => 'Сервер удаляется. Дождитесь статуса «Сервер удалён».',
  paid_period: (d) => 'Оплачено до ' + ruDate(d) + '. Верните деньги или дождитесь конца срока.',
  invite_filling: () => 'Клиент сейчас заполняет анкету по ссылке. Дождитесь или отзовите ссылку.',
  server_alive: () => 'Сначала удалите сервер.',
  server_alive_client: () => 'Сервер у клиента: отметьте «Сервер остаётся у клиента» или удалите сервер.',
  pool_held: (d) => 'За установкой закреплён ресурс пула (' + (POOL_RU[d] || d) + '). Освободите его.',
  auth_assigned: (d) => 'За установкой закреплены авторизации агентов (' + d + '). Верните их в пул.',
  job_running: (d) => 'Идёт задание ' + d + '. Дождитесь окончания.',
  portal_unreachable: () => 'Портал не ответил: сервер и пул проверить нельзя. Повторите позже.',
};
const blocker = (code, detail = '') => ({ code, detail: String(detail || ''), message: (BLOCK[code] || (() => code))(detail) });

export function createCustomerDesk({ db, portal, journal, err, now, list, resolveCustomer, isAdmin = () => false }) {
  const getCustomerRow = (id) => db.prepare('SELECT id, name, email, telegram, phone, note, is_test AS isTest, archived_at AS archivedAt, archived_by AS archivedBy, archive_reason AS archiveReason, merged_into AS mergedInto, created_at AS createdAt FROM portal_customers WHERE id=?').get(Number(id));
  const getCard = (id) => db.prepare('SELECT id, customer_id AS customerId, status, period_end AS periodEnd, tariff_id AS tariffId, blocker, archived_at AS archivedAt, reserve_ref AS reserveRef FROM portal_installations WHERE id=?').get(String(id || ''));
  const TEST = /^(?:e2e\+[a-z0-9-]{1,40}@example\.com|mvoevodskiy\+e2e-[a-z0-9-]{1,40}@mail\.grokbot\.com)$/i;
  const view = (row) => row && ({ ...row, isTest: row.isTest === 1 || TEST.test(String(row.email || '')) });

  function needCustomer(id) {
    const row = Number.isInteger(Number(id)) && Number(id) > 0 ? getCustomerRow(id) : null;
    if (!row) throw err(404, 'UNKNOWN_CUSTOMER', 'Клиент не найден.');
    return view(row);
  }
  function needCard(id) {
    const row = getCard(id);
    if (!row) throw err(404, 'UNKNOWN_INSTALLATION', 'Установка не найдена.');
    return row;
  }
  function needReason(reason) {
    const text = String(reason || '').trim().slice(0, 300);
    if (!text) throw err(400, 'BAD_REASON', 'Укажите причину.');
    return text;
  }

  function invitesOf(id) {
    return db.prepare('SELECT id, used_at AS usedAt, form_until AS formUntil, completed_at AS completedAt, revoked_at AS revokedAt FROM portal_invites WHERE installation_id=?').all(id);
  }

  function journalPage({ installationId = '', customerId = 0, before = 0, limit = 50 } = {}) {
    const cap = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const under = Number(before) > 0 ? Number(before) : Number.MAX_SAFE_INTEGER;
    let rows;
    const cols = 'id, installation_id AS installationId, customer_id AS customerId, job_type AS jobType, job_id AS jobId, actor, card_payment AS cardPayment, detail, created_at AS createdAt';
    if (installationId) {
      rows = db.prepare('SELECT ' + cols + ' FROM portal_journal WHERE installation_id=? AND id<? ORDER BY id DESC LIMIT ?').all(String(installationId), under, cap + 1);
    } else if (Number(customerId) > 0) {
      rows = db.prepare('SELECT ' + cols + ' FROM portal_journal WHERE (customer_id=? OR installation_id IN (SELECT id FROM portal_installations WHERE customer_id=?)) AND id<? ORDER BY id DESC LIMIT ?')
        .all(Number(customerId), Number(customerId), under, cap + 1);
    } else {
      rows = db.prepare('SELECT ' + cols + ' FROM portal_journal WHERE id<? ORDER BY id DESC LIMIT ?').all(under, cap + 1);
    }
    const more = rows.length > cap;
    const items = rows.slice(0, cap).map((row) => {
      let detail = null;
      try { detail = row.detail ? JSON.parse(row.detail) : null; } catch { detail = null; }
      return { ...row, detail };
    });
    return { items, nextBefore: more ? items[items.length - 1].id : null };
  }

  function notesOf({ customerId = 0, installationId = '' }) {
    const cols = 'id, customer_id AS customerId, installation_id AS installationId, body, author, created_at AS createdAt';
    if (installationId) return db.prepare('SELECT ' + cols + ' FROM portal_notes WHERE installation_id=? AND deleted_at IS NULL ORDER BY id DESC').all(String(installationId));
    return db.prepare('SELECT ' + cols + ' FROM portal_notes WHERE deleted_at IS NULL AND (customer_id=? OR installation_id IN (SELECT id FROM portal_installations WHERE customer_id=?)) ORDER BY id DESC')
      .all(Number(customerId), Number(customerId));
  }

  async function allRows() {
    return list({ archived: true });
  }

  function summary(customer, rows, at) {
    const mine = rows.filter((row) => row.customerId === customer.id);
    const live = mine.filter((row) => !row.archivedAt);
    const stage = customerStage(customer, mine, at);
    return {
      ...customer,
      stage,
      stageLabel: STAGE_LABEL[stage] || stage,
      installations: { total: mine.length, live: live.length, archived: mine.length - live.length },
      installationIds: live.map((row) => row.id),
      statuses: live.map((row) => row.displayStatus),
      periodEnd: live.map((row) => row.periodEnd || '').sort().pop() || '',
    };
  }

  // Предусловия архива установки (5.2): CRM (статус, срок, ссылка) плюс Портал (сервер, пул, авторизации, задания).
  async function archiveCheck({ installationId, serverWithClient = false }) {
    const card = needCard(installationId);
    const out = [];
    let installer = null;
    if (portal) {
      try {
        const remote = await portal.installer({ action: 'archive_check', installationId: card.id, serverWithClient: serverWithClient === true });
        installer = remote.installation || null;
        for (const item of remote.blockers || []) out.push(blocker(item.code, item.detail));
      } catch (e) {
        if (e.code !== 'not_found') out.push(blocker('portal_unreachable'));
      }
    }
    const status = displayStatus({ ...card, installer }, now());
    if (card.status === 'delete_queued' && status === 'delete_queued') out.push(blocker('delete_pending'));
    else if (CLOSABLE.has(status)) out.push(blocker('close_first'));
    else if (!ARCHIVABLE.has(status) && !(serverWithClient && !installer?.ourServer && status !== 'delete_queued')) out.push(blocker('status_live', status));
    if (card.periodEnd && card.periodEnd > now() && status !== 'refunded') out.push(blocker('paid_period', card.periodEnd));
    if (invitesOf(card.id).some((inv) => inv.usedAt && !inv.completedAt && !inv.revokedAt && inv.formUntil > now())) out.push(blocker('invite_filling'));
    return { installationId: card.id, status, blockers: out, canArchive: out.length === 0, portalKnown: Boolean(installer) };
  }

  async function archiveOne(card, { reason, serverWithClient, actor }) {
    const check = await archiveCheck({ installationId: card.id, serverWithClient });
    if (check.blockers.length) {
      throw Object.assign(err(409, 'ARCHIVE_BLOCKED', check.blockers.map((b) => b.message).join(' ')), { blockers: check.blockers });
    }
    const at = now();
    // Неоткрытая ссылка отзывается сама.
    for (const inv of invitesOf(card.id)) {
      if (!inv.usedAt && !inv.completedAt && !inv.revokedAt) {
        db.prepare('UPDATE portal_invites SET revoked_at=? WHERE id=?').run(at, inv.id);
        journal(card.id, 'invite_revoked', String(inv.id), actor, { by: 'archive' });
      }
    }
    if (check.portalKnown) {
      // Карта (rebill) отвязывается: автопродления по архивной установке нет. Отказ Портала архив не останавливает.
      try { await portal.unbind({ installation_id: card.id }); } catch { /* карты могло и не быть */ }
      try {
        await portal.installer({ action: 'archive', installationId: card.id, reason, actor, serverWithClient: serverWithClient === true });
      } catch (e) {
        if (Array.isArray(e.blockers)) {
          const blockers = e.blockers.map((item) => blocker(item.code, item.detail));
          throw Object.assign(err(409, 'ARCHIVE_BLOCKED', blockers.map((b) => b.message).join(' ')), { blockers });
        }
        if (e.code !== 'not_found') throw err(502, 'PORTAL_FAILED', 'Портал не принял архивацию. Повторите позже.');
      }
    }
    db.prepare('UPDATE portal_installations SET archived_at=?, archived_by=?, archive_reason=? WHERE id=?').run(at, actor, reason, card.id);
    journal(card.id, 'archived', '', actor, { reason, serverWithClient: serverWithClient === true });
    return at;
  }

  return {
    journalPage,

    // ClientPanel → register.mjs. ID чата и покупателя независимы.
    async chatCustomer(clientId) {
      const chat = db.prepare(`SELECT telegram_id, username FROM clients c WHERE c.id=?
        AND NOT EXISTS (SELECT 1 FROM deleted_clients WHERE client_id=c.id)`).get(clientId);
      const empty = { customer: null, installations: [] };
      if (!chat) return empty;
      const handle = value => String(value || '').trim().toLowerCase()
        .replace(/^(?:https?:\/\/)?t\.me\//, '').replace(/^@/, '').replace(/\/$/, '');
      const username = handle(chat.username);
      const rows = db.prepare("SELECT id,name,telegram FROM portal_customers WHERE archived_at IS NULL AND merged_into IS NULL AND telegram<>''").all();
      let matches = rows.filter(row => /^\d+$/.test(chat.telegram_id) && row.telegram.trim() === String(chat.telegram_id));
      const byId = matches.length > 0;
      if (!byId && /^[a-z][a-z0-9_]*$/.test(username)) matches = rows.filter(row => handle(row.telegram) === username);
      if (matches.length !== 1) return { ...empty, ambiguous: matches.length > 1 };
      const { installations, installerError } = await allRows();
      const customer = matches[0];
      return { customer, byId, installerError, installations: installations
        .filter(row => row.customerId === customer.id && !row.archivedAt)
        .map(row => ({ id: row.id, host: row.installer?.host || '', status: row.displayStatus || row.status })) };
    },

    async listCustomers({ q = '', f = '', archived = '', test = '' } = {}) {
      const all = await allRows();
      const at = now();
      let rows = all.customers.map((customer) => summary(customer, all.installations, at));
      const showArchived = String(archived);
      if (showArchived === '1') rows = rows.filter((row) => row.archivedAt);
      else if (showArchived !== 'all') rows = rows.filter((row) => !row.archivedAt);
      if (String(test) === '1') rows = rows.filter((row) => row.isTest);
      else if (String(test) === '0') rows = rows.filter((row) => !row.isTest);
      const filters = { active: 'active', debtors: 'debtor', leads: 'lead', installing: 'installing', invited: 'invited', gone: 'gone' };
      if (filters[f]) rows = rows.filter((row) => row.stage === filters[f]);
      if (f === 'candidates') rows = rows.filter((row) => !row.archivedAt && row.stage === 'gone');
      const needle = String(q || '').trim().toLowerCase();
      if (needle) {
        rows = rows.filter((row) => [row.id, row.name, row.email, row.telegram, row.phone, ...row.installationIds]
          .some((value) => String(value || '').toLowerCase().includes(needle)));
      }
      const orphans = all.installations.filter((row) => !row.customerId && !row.archivedAt).map((row) => ({
        id: row.id, displayStatus: row.displayStatus, host: row.installer?.host || null, origin: row.installer?.origin || '',
      }));
      return { customers: rows, orphans, installerError: all.installerError };
    },

    async getCustomer({ customerId, before = 0 }) {
      const customer = needCustomer(customerId);
      const all = await allRows();
      const mine = all.installations.filter((row) => row.customerId === customer.id);
      const ids = new Set(mine.map((row) => row.id));
      const requests = all.paymentRequests.filter((req) => [...ids].some((id) => req.body.includes('Установка: ' + id)));
      return {
        customer: summary(customer, all.installations, now()),
        installations: mine,
        notes: notesOf({ customerId: customer.id }),
        journal: journalPage({ customerId: customer.id, before }),
        paymentRequests: requests,
        installerError: all.installerError,
      };
    },

    updateCustomer({ customerId, patch = {}, actor }) {
      const customer = needCustomer(customerId);
      const keys = Object.keys(patch || {}).filter((key) => ['name', 'email', 'telegram', 'phone', 'note', 'isTest'].includes(key));
      if (customer.archivedAt && keys.some((key) => key !== 'note')) throw err(409, 'ARCHIVED_READONLY', 'Клиент в архиве: доступна только заметка.');
      const next = {};
      if ('name' in patch) {
        next.name = String(patch.name || '').trim().slice(0, 120);
        if (!next.name) throw err(400, 'BAD_NAME', 'Нужно имя клиента.');
      }
      if ('email' in patch) {
        next.email = String(patch.email || '').trim();
        if (next.email && (!EMAIL.test(next.email) || next.email.length > 200)) throw err(400, 'BAD_EMAIL', 'Некорректная электронная почта.');
        const taken = next.email ? db.prepare('SELECT id FROM portal_customers WHERE lower(email)=lower(?) AND id<>?').get(next.email, customer.id) : null;
        if (taken) throw err(409, 'EMAIL_TAKEN', 'Эта почта уже у клиента №' + taken.id + '. Откройте его карточку.');
      }
      if ('telegram' in patch) next.telegram = String(patch.telegram || '').trim().slice(0, 200).replace(/[\r\n]/g, ' ');
      if ('phone' in patch) next.phone = String(patch.phone || '').trim().slice(0, 50).replace(/[\r\n]/g, ' ');
      if ('note' in patch) next.note = String(patch.note || '').trim().slice(0, 2000);
      if ('isTest' in patch) next.is_test = patch.isTest === true ? 1 : 0;
      const cols = Object.keys(next);
      if (!cols.length) return { customer: needCustomer(customer.id) };
      db.prepare('UPDATE portal_customers SET ' + cols.map((c) => c + '=?').join(', ') + ' WHERE id=?').run(...cols.map((c) => next[c]), customer.id);
      journal(null, 'customer_updated', '', actor, { fields: cols }, customer.id);
      return { customer: needCustomer(customer.id) };
    },

    async getInstallation({ installationId, before = 0 }) {
      const id = String(installationId || '');
      const all = await allRows();
      const row = all.installations.find((item) => item.id === id);
      if (!row) throw err(404, 'UNKNOWN_INSTALLATION', 'Установка не найдена.');
      const customer = row.customerId ? view(getCustomerRow(row.customerId)) : null;
      const invite = db.prepare('SELECT id, note, created_at AS createdAt, expires_at AS expiresAt, used_at AS usedAt, completed_at AS completedAt, revoked_at AS revokedAt FROM portal_invites WHERE installation_id=?').get(id) || null;
      return { installation: row, customer, invite, notes: notesOf({ installationId: id }), journal: journalPage({ installationId: id, before }) };
    },

    archiveCheck,

    async archiveInstallation({ installationId, reason, serverWithClient = false, actor }) {
      const card = needCard(installationId);
      const why = needReason(reason);
      if (card.archivedAt) return { installationId: card.id, archivedAt: card.archivedAt, already: true };
      const at = await archiveOne(card, { reason: why, serverWithClient, actor });
      return { installationId: card.id, archivedAt: at };
    },

    async unarchiveInstallation({ installationId, actor }) {
      const card = needCard(installationId);
      if (!card.archivedAt) return { installationId: card.id, archivedAt: null, already: true };
      const owner = card.customerId ? getCustomerRow(card.customerId) : null;
      if (owner?.archivedAt) throw err(409, 'CUSTOMER_ARCHIVED', 'Клиент этой установки в архиве. Сначала администратор возвращает клиента.');
      if (portal) {
        try { await portal.installer({ action: 'unarchive', installationId: card.id, actor }); }
        catch (e) { if (e.code !== 'not_found') throw err(502, 'PORTAL_FAILED', 'Портал не принял возврат из архива. Повторите позже.'); }
      }
      db.prepare("UPDATE portal_installations SET archived_at=NULL, archived_by=NULL, archive_reason='' WHERE id=?").run(card.id);
      journal(card.id, 'unarchived', '', actor);
      return { installationId: card.id, archivedAt: null };
    },

    // Клиент уходит в архив, только если все его рабочие установки можно архивировать; они уходят вместе с ним.
    async archiveCustomer({ customerId, reason, serverWithClient = false, actor }) {
      const customer = needCustomer(customerId);
      const why = needReason(reason);
      if (customer.archivedAt) return { customerId: customer.id, archivedAt: customer.archivedAt, installations: [], already: true };
      const cards = db.prepare('SELECT id FROM portal_installations WHERE customer_id=? AND archived_at IS NULL').all(customer.id);
      const blocked = [];
      for (const { id } of cards) {
        const check = await archiveCheck({ installationId: id, serverWithClient });
        for (const b of check.blockers) blocked.push({ installationId: id, ...b });
      }
      if (blocked.length) {
        const text = 'У клиента есть рабочие установки. ' + [...new Set(blocked.map((b) => b.installationId))]
          .map((id) => id + ': ' + blocked.filter((b) => b.installationId === id).map((b) => b.message).join(' ')).join(' ');
        throw Object.assign(err(409, 'CUSTOMER_HAS_LIVE', text), { blockers: blocked });
      }
      const archived = [];
      for (const { id } of cards) {
        await archiveOne(needCard(id), { reason: why, serverWithClient, actor });
        archived.push(id);
      }
      const at = now();
      db.prepare('UPDATE portal_customers SET archived_at=?, archived_by=?, archive_reason=? WHERE id=?').run(at, actor, why, customer.id);
      journal(null, 'customer_archived', '', actor, { reason: why, installations: archived }, customer.id);
      return { customerId: customer.id, archivedAt: at, installations: archived };
    },

    // Только админ (register.mjs). Установки остаются в архиве — их возвращают по одной.
    unarchiveCustomer({ customerId, actor }) {
      const customer = needCustomer(customerId);
      if (!customer.archivedAt) return { customerId: customer.id, archivedAt: null, already: true };
      db.prepare("UPDATE portal_customers SET archived_at=NULL, archived_by=NULL, archive_reason='' WHERE id=?").run(customer.id);
      journal(null, 'customer_unarchived', '', actor, null, customer.id);
      return { customerId: customer.id, archivedAt: null };
    },

    // «Сменить клиента» — только админ.
    moveInstallation({ installationId, customerId, actor }) {
      const card = needCard(installationId);
      if (card.archivedAt) throw err(409, 'ARCHIVED_READONLY', 'Установка в архиве: сначала верните её из архива.');
      const target = needCustomer(customerId);
      if (target.archivedAt) throw err(409, 'CUSTOMER_ARCHIVED', 'Клиент в архиве. Сначала администратор возвращает его из архива.');
      if (card.customerId === target.id) return { installationId: card.id, customerId: target.id, previousCustomerId: target.id };
      db.prepare('UPDATE portal_installations SET customer_id=? WHERE id=?').run(target.id, card.id);
      const detail = { from: card.customerId, to: target.id };
      journal(card.id, 'customer_changed', '', actor, detail, target.id);
      if (card.customerId) journal(card.id, 'customer_changed', '', actor, detail, card.customerId);
      return { installationId: card.id, customerId: target.id, previousCustomerId: card.customerId };
    },

    // Сирота: установка есть в Портале, карточки в CRM нет. Привязка создаёт карточку у выбранного клиента.
    async attachInstallation({ installationId, customerId, actor }) {
      const id = String(installationId || '');
      if (getCard(id)) throw err(409, 'ALREADY_LINKED', 'У установки уже есть клиент. Сменить клиента может администратор.');
      const target = needCustomer(customerId);
      if (target.archivedAt) throw err(409, 'CUSTOMER_ARCHIVED', 'Клиент в архиве. Сначала администратор возвращает его из архива.');
      if (!portal) throw err(503, 'PORTAL_OFF', 'Сервис заданий не подключён.');
      let remote;
      try { remote = await portal.installations(); } catch { throw err(502, 'PORTAL_FAILED', 'Портал не ответил. Повторите позже.'); }
      const item = (remote.installations || []).find((row) => row.id === id);
      if (!item) throw err(404, 'UNKNOWN_INSTALLATION', 'Установка не найдена.');
      let sub = null;
      try { sub = await portal.subscription(id); } catch { sub = null; }
      db.prepare('INSERT INTO portal_installations(id, customer_id, tariff_id, period_end, status, blocker, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)').run(
        id, target.id, sub?.tariff_id || '', sub?.period_end || '', item.status || 'new', item.error || '', now(),
      );
      journal(id, 'attached', '', actor, { customerId: target.id }, target.id);
      return { installationId: id, customerId: target.id };
    },

    closeInstallation({ installationId, reason, actor }) {
      const card = needCard(installationId);
      if (card.archivedAt) throw err(409, 'ARCHIVED_READONLY', 'Установка в архиве: сначала верните её из архива.');
      if (!CLOSABLE.has(card.status)) throw err(409, 'CLOSE_NOT_ALLOWED', 'Закрыть без оплаты можно только лид или заказ, который ещё не оплачен.');
      const why = needReason(reason);
      db.prepare("UPDATE portal_installations SET status='closed', closed_reason=? WHERE id=?").run(why, card.id);
      journal(card.id, 'closed', '', actor, { reason: why, from: card.status });
      return { installationId: card.id, status: 'closed', closedReason: why };
    },

    async checkServer({ installationId, actor }) {
      const card = needCard(installationId);
      if (card.archivedAt) throw err(409, 'ARCHIVED_READONLY', 'Установка в архиве: сначала верните её из архива.');
      if (!portal) throw err(503, 'PORTAL_OFF', 'Сервис заданий не подключён.');
      let result;
      try { result = await portal.installer({ action: 'server_check', installationId: card.id }); } catch (e) {
        const known = {
          no_server: [409, 'NO_SERVER', 'У установки не задан ни сервер хостера, ни адрес SSH.'],
          no_host: [409, 'NO_HOST', 'У установки не задан адрес сервера.'],
          ssh_unavailable: [503, 'SSH_UNAVAILABLE', 'SSH-проверка сейчас недоступна в Портале.'],
          not_found: [404, 'UNKNOWN_INSTALLATION', 'Установки нет в Портале.'],
          no_platform_token: [409, 'NO_PLATFORM_TOKEN', 'Нет токена площадки хостера для этой установки.'],
          unsupported_hoster: [409, 'UNSUPPORTED_HOSTER', 'Этого хостера проверить нельзя.'],
        }[e.code] || [502, 'HOSTER_UNREACHABLE', 'Хостер не ответил. Статус не менялся, повторите позже.'];
        throw err(...known);
      }
      const check = result.check || {};
      if (check.exists === false && check.status === 'server_gone' && !['deleted', 'closed', 'revoked'].includes(card.status)) {
        db.prepare("UPDATE portal_installations SET status='server_gone', blocker='' WHERE id=?").run(card.id);
      }
      const mode = check.mode || (check.ssh ? 'ssh' : 'hoster');
      const reachable = check.reachable === true || (mode !== 'ssh' && check.exists === true);
      journal(card.id, 'server_check', '', actor, {
        mode, exists: check.exists === true, reachable, state: check.state || '', botState: check.ssh?.botState || '',
      });
      const fresh = getCard(card.id);
      return {
        installationId: card.id, mode, exists: check.exists === true, reachable, state: check.state || '',
        checkedAt: check.checkedAt || now(), ssh: check.ssh || null,
        status: fresh.status, displayStatus: displayStatus({ ...fresh, installer: result.installation || null }, now()),
        installer: result.installation || null,
      };
    },

    async installationAgentAuths({ installationId }) {
      const card = needCard(installationId);
      if (!portal) throw err(503, 'PORTAL_OFF', 'Сервис заданий не подключён.');
      let data;
      try { data = await portal.auths(); } catch (e) {
        if (e.code === 'pool_off') throw err(503, 'POOL_OFF', 'Пул авторизаций агентов не подключён в Портале.');
        throw err(502, 'PORTAL_UNREACHABLE', 'Не удалось получить сводку пула авторизаций из Портала.');
      }
      const agents = ['cursor', 'grok', 'codex', 'claude'];
      const records = Array.isArray(data?.records) ? data.records : [];
      const rawSummary = data?.summary && typeof data.summary === "object" ? data.summary : {};
      const summary = {};
      for (const name of agents) {
        const s = rawSummary[name];
        const mine = records.filter((r) => r.agent === name);
        summary[name] = s ? {
          total: Number(s.total || 0),
          available: Number(s.available || 0),
          assigned: Number(s.assigned || 0),
          dirty: Number(s.dirty || 0),
        } : {
          total: mine.length,
          available: mine.filter((r) => r.status === 'available').length,
          assigned: mine.filter((r) => r.status === 'assigned').length,
          dirty: mine.filter((r) => r.status === 'dirty').length,
        };
      }
      const safeSlot = (row) => ({
        id: row.id,
        agent: row.agent,
        label: row.label || null,
        status: row.status,
        assignedAt: row.assigned_at || null,
        deliveredAt: row.delivered_at || null,
        addedAt: row.added_at || null,
        uses: Number(row.uses || 0),
        fingerprint: row.fingerprint || null,
        error: row.error || null,
      });
      const assigned = records.filter((row) => row.status === 'assigned' && row.installation_id === card.id).map(safeSlot);
      const available = records.filter((row) => row.status === 'available').map(safeSlot);
      return { installationId: card.id, agents, summary, assigned, available };
    },

    async applyAgentAuth({ installationId, agent, slotId, actor }) {
      const card = needCard(installationId);
      if (card.archivedAt) throw err(409, 'ARCHIVED_READONLY', 'Установка в архиве: сначала верните её из архива.');
      if (!portal) throw err(503, 'PORTAL_OFF', 'Сервис заданий не подключён.');
      const allowedAgents = new Set(['cursor', 'grok', 'codex', 'claude']);
      const cleanAgent = String(agent || '').trim().toLowerCase();
      const cleanSlotId = String(slotId || '').trim();
      if (cleanAgent && !allowedAgents.has(cleanAgent)) throw err(400, 'BAD_AGENT', 'Неизвестный агент. Доступны: Cursor, Grok, Codex, Claude.');
      if (cleanSlotId && !/^auth_[A-Za-z0-9_-]{4,64}$/.test(cleanSlotId)) throw err(400, 'UNKNOWN_AUTH', 'Некорректный идентификатор слота пула.');
      if (!cleanAgent && !cleanSlotId) throw err(400, 'BAD_AGENT', 'Выберите агента или слот из пула.');
      let result;
      try {
        result = await portal.installer({
          action: 'agent_auth_apply',
          installationId: card.id,
          ...(cleanAgent ? { agent: cleanAgent } : {}),
          ...(cleanSlotId ? { slotId: cleanSlotId } : {}),
        });
      } catch (e) {
        const known = {
          bad_agent: [400, 'BAD_AGENT', 'Неизвестный агент. Доступны: Cursor, Grok, Codex, Claude.'],
          bad_seat: [400, 'BAD_SEAT', 'Некорректный пользователь сервера установки.'],
          not_found: [404, 'UNKNOWN_INSTALLATION', 'Установка или слот пула не найдены в Портале.'],
          no_host: [409, 'NO_HOST', 'У установки не задан адрес сервера.'],
          no_auth_slot: [409, 'NO_AUTH_SLOT', 'В пуле нет свободных слотов для этого агента.'],
          slot_unavailable: [409, 'SLOT_UNAVAILABLE', 'Выбранный слот пула уже занят или недоступен.'],
          agent_already_assigned: [409, 'AGENT_ALREADY_ASSIGNED', 'К этой установке уже привязан другой слот этого агента.'],
          archived_readonly: [409, 'ARCHIVED_READONLY', 'Установка в архиве: сначала верните её из архива.'],
          agent_auth_unavailable: [503, 'POOL_OFF', 'Пул авторизаций агентов не подключён в Портале.'],
          ssh_unavailable: [503, 'SSH_UNAVAILABLE', 'SSH-доставка сейчас недоступна в Портале.'],
          agent_auth_delivery_failed: [502, 'AGENT_AUTH_DELIVERY_FAILED', 'Не удалось доставить авторизацию на сервер по SSH. Проверьте доступность сервера и ключ Портала.'],
        }[e.code] || [502, 'AGENT_AUTH_APPLY_FAILED', 'Не удалось применить авторизацию из пула. Повторите позже.'];
        throw err(...known);
      }
      const slot = result.slot || null;
      journal(card.id, 'agent_auth_apply', slot?.id || '', actor || 'crm', {
        agent: slot?.agent || cleanAgent || null,
        slotId: slot?.id || cleanSlotId || null,
        label: slot?.label || null,
        reused: result.reused === true,
      });
      return {
        installationId: card.id,
        slot,
        reused: result.reused === true,
        installer: result.installation || null,
      };
    },
    addNote({ customerId, installationId, body, actor }) {
      const text = String(body || '').trim().slice(0, 2000);
      if (!text) throw err(400, 'BAD_NOTE', 'Пустая заметка.');
      let cid = null;
      let iid = null;
      if (installationId) { const card = needCard(installationId); iid = card.id; cid = card.customerId || null; }
      else cid = needCustomer(customerId).id;
      const id = Number(db.prepare('INSERT INTO portal_notes(customer_id, installation_id, body, author, created_at) VALUES(?, ?, ?, ?, ?)').run(cid, iid, text, actor, now()).lastInsertRowid);
      journal(iid, 'note', String(id), actor, null, cid);
      return { id, customerId: cid, installationId: iid, body: text, author: actor };
    },

    deleteNote({ id, actor, admin = false }) {
      const row = db.prepare('SELECT id, author, customer_id AS customerId, installation_id AS installationId FROM portal_notes WHERE id=? AND deleted_at IS NULL').get(Number(id));
      if (!row) throw err(404, 'UNKNOWN_NOTE', 'Заметка не найдена.');
      if (!admin && row.author !== actor) throw err(403, 'FORBIDDEN', 'Удалить чужую заметку может только администратор.');
      db.prepare('UPDATE portal_notes SET deleted_at=? WHERE id=?').run(now(), row.id);
      journal(row.installationId, 'note_deleted', String(row.id), actor, null, row.customerId);
      return { id: row.id, deleted: true };
    },
  };
}
