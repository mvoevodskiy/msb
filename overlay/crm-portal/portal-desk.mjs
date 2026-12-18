/** Ручные действия Портала из CRM и заявки с сайта.
 * Карта и токен бота сюда не принимаются.
 * Заявка с сайта сразу пишет portal_payment_requests и установку awaiting_payment.
 * CONFIRMED в Портале выбирает ветку установки. syncSiteOrder переносит её статус на карточку.
 * Проверка: tests/portal-desk.test.mjs и tests/site-order.test.mjs. */
import { createHash, randomBytes } from 'node:crypto';
import { createPortalClient } from './portal-client.mjs';
import { INSTALLER_STICKY, displayStatus } from './portal-status.mjs';
import { createCustomerDesk } from './portal-customers.mjs';

let apiError = (status, code, message) => Object.assign(new Error(message || code), { status, code });
let now = () => new Date().toISOString();

export function bindPortal(deps = {}) {
  if (deps.apiError) apiError = deps.apiError;
  if (deps.now) now = deps.now;
}

const TARIFFS = new Set(['start', 'full', 'max']);
const TEST_EMAIL = /^(?:e2e\+[a-z0-9-]{1,40}@example\.com|mvoevodskiy\+e2e-[a-z0-9-]{1,40}@mail\.grokbot\.com)$/i;
// Код брони сервера (bin/ref-link.mjs в Портале): сайт кладёт его в заказ из HttpOnly-cookie, браузер сам его не присылает.
const REF_CODE = /^r-[a-z2-7]{26}$/;
// Новый код брони: r-<26 символов base32>, 128 бит случайности (как src/pools/ref.mjs в Портале).
const REF_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
// Пользователь SSH для ключа Портала: пусто и «root» → root; иначе имя Linux.
export function sshLogin(raw) {
  const text = String(raw ?? '').trim();
  const name = text === '' || text.toLowerCase() === 'root' ? 'root' : text;
  return /^[a-z_][a-z0-9_-]{0,31}$/.test(name) ? name : '';
}

// Старый Портал отдаёт только скрипт: ключ в строке KEY='…'.
export function keyFromScript(script) {
  const match = /^KEY='([^'\n]+)'$/m.exec(String(script || ''));
  return match ? match[1].trim() : '';
}

// Одна строка для терминала под нужным пользователем: ключ в ~/.ssh/authorized_keys.
export function keyCommand(publicKey) {
  const key = "'" + String(publicKey || '').trim().replaceAll("'", "'\\''") + "'";
  return 'mkdir -p ~/.ssh && chmod 700 ~/.ssh && echo ' + key + ' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys';
}

export function newRefCode() {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of randomBytes(16)) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += REF_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += REF_ALPHABET[(value << (5 - bits)) & 31];
  return 'r-' + out;
}
export function cleanRef(value) {
  const code = String(value || '').trim().toLowerCase();
  return REF_CODE.test(code) ? code : '';
}
const CARD_SEGMENTS = new Set(['card', 'cards', 'pan', 'cvv', 'cvc', 'cvv2', 'cvc2', 'cardnumber', 'cardholder']);

// Поле карты по границам сегментов ключа: card, pan, cvv, cvc, card_number, cardNumber.
// Обычные ключи вроде company или expand не задевает.
export function isCardKey(key) {
  const raw = String(key || '');
  if (/номер[\s_-]*карт|^карт[аы]?$/i.test(raw)) return true;
  const parts = raw.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return parts.some((part) => CARD_SEGMENTS.has(part)) || CARD_SEGMENTS.has(parts.join(''));
}
const JOB_ACTIONS = new Set([
  'system_reinstall', 'bot_install', 'bot_reinstall', 'bot_remove', 'server_delete', 'data_wipe', 'server_recreate', 'backup_restore',
]);
const CONFIRM = new Set(['system_reinstall', 'bot_remove', 'server_delete', 'drop_admin_key', 'data_wipe', 'server_recreate', 'server_stop', 'server_start']);
const POOL_KINDS = new Set(['servers', 'models', 'bots']);

const TEXT = {
  bad_pool: 'Пул должен быть servers, models или bots.',
  dup_server: 'Такой сервер уже есть в пуле.',
  bad_agent: 'Агент: cursor, grok, codex или claude.',
  bad_auth_path: 'Этот файл не входит в набор авторизации агента.',
  bad_auth_file: 'Файл авторизации пустой, слишком большой или не JSON.',
  auth_missing_main: 'Нет главного файла авторизации агента.',
  assigned: 'Авторизация занята установкой. Сначала освободите её (с подтверждением).',
  auth_store_off: 'Хранилище авторизаций на Портале не включено.',
  bad_tg: 'Нужен числовой Telegram ID владельца токена.',
  bad_kind: 'Вид токена: install_box, installer_session или admin_publish.',
  bad_scope: 'Неизвестное право токена.',
  bad_model: 'Нужны название и ключ модели (без пробелов).',
  bad_env_key: 'Переменная окружения: латиница в верхнем регистре, цифры и _, от 3 символов.',
  bad_bot: 'Нужны название и токен Telegram-бота вида 123456:ABC…',
  bad_username: 'Имя бота: латиница, цифры и _, от 5 символов.',
  bad_reserve: 'Бронь: installation:…, email:…, tg:… или метка без пробелов.',
  hoster_rejected: 'Хостер не принял токен площадки.',
  pool_off: 'Пулы на Портале не включены.',
  dup_model: 'Такой ключ модели уже есть в пуле.',
  dup_bot: 'Такой бот уже есть в пуле.',
  not_free: 'Удалить можно только свободную запись пула.',
  bad_provider: 'Площадка должна быть netangels или hetzner.',
  not_found: 'Установка не найдена.',
  no_host: 'У сервера ещё нет адреса.',
  no_server: 'У установки нет сервера хостера (для своего сервера эта операция не применяется).',
  ssh_unavailable: 'SSH-проверка сейчас недоступна в Портале.',
  confirm_required: 'Нужно подтверждение.',
  bad_token: 'Нужен токен Telegram-бота.',
  bad_admin: 'ID админа — целое число Telegram.',
  bad_platform_token: 'Токен площадки не принят.',
  bot_token_refused: 'Это токен бота. Нужен токен площадки.',
  bad_provider: 'Площадка: NetAngels, Hetzner или DigitalOcean.',
  bad_host: 'Нужен адрес сервера.',
  bad_user: 'Имя пользователя: латиница, цифры, _ и -.',
  no_key: 'У Портала нет публичного ключа SSH. Проверьте сервис установщика.',
  bad_reinstall: 'Переустановка бота: с данными или без данных.',
  bad_action: 'Это действие из CRM не ставится.',
  operation_running: 'По этой установке уже идёт операция установщика. Дождитесь её окончания.',
  no_release: 'В Портале нет опубликованного выпуска core.',
  no_host: 'У установки не задан адрес сервера.',
  archived_readonly: 'Установка в архиве: сначала верните её из архива.',
  bad_restore: 'Нужен набор копии: проекты, workspace или параметры бота.',
  no_admin: 'В установщике не задан администратор.',
  tbank_off: 'Песочница Т-Банка не настроена.',
  tbank_forbidden: 'Песочница Т-Банка не пускает адрес сервера. Добавь его в белый список тестовой среды.',
  tbank_ca: 'На сервере нет российского корневого сертификата для Т-Банка.',
  tbank_unreachable: 'Т-Банк сейчас не отвечает.',
  unknown_tariff: 'Неизвестный тариф.',
  bad_branch: 'Для этого тарифа ключ хостинга не нужен.',
  zero_months: 'Срок короче половины месяца. Запустите без оплаты или выберите более длинный срок.',
  past: 'Дата конца уже прошла.',
  bad_date: 'Нужна дата конца срока.',
  bad_amount: 'Сумма возврата — рубли, не больше двух знаков после запятой.',
  amount_too_large: 'Сумма больше остатка этого платежа.',
  nothing_to_refund: 'Подтверждённого платежа для возврата нет.',
  PORTAL_OFF: 'Сервис заданий не подключён.',
};

function kopecks(value) {
  if (value == null || value === '') return null;
  const text = String(value).trim().replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(text) || Number(text) <= 0) throw apiError(400, 'bad_amount', TEXT.bad_amount);
  return Math.round(Number(text) * 100);
}

const INVITE_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const INVITE_FORM_HOURS = 48;
const tokenHash = (token) => createHash('sha256').update(String(token)).digest('hex');
const plusMs = (iso, ms) => new Date(Date.parse(iso) + ms).toISOString();

export const CUSTOMER_COLUMNS = `id, name, email, telegram, phone, note, is_test AS isTest, archived_at AS archivedAt,
  archived_by AS archivedBy, archive_reason AS archiveReason, merged_into AS mergedInto, created_at AS createdAt`;
export const INSTALLATION_COLUMNS = `id, customer_id AS customerId, tariff_id AS tariffId, period_end AS periodEnd, status, blocker,
  created_at AS createdAt, archived_at AS archivedAt, archived_by AS archivedBy, archive_reason AS archiveReason, closed_reason AS closedReason`;
export function customerView(row) {
  return { ...row, isTest: row.isTest === 1 || TEST_EMAIL.test(String(row.email || '')) };
}
export { TEST_EMAIL };

export function createPortalDesk({ db, config, fetchImpl, inviteDays }) {
  const inviteTtlDays = Number(inviteDays) > 0 ? Number(inviteDays) : 14;
  const portal = config.portalJobsUrl
    ? createPortalClient({ baseUrl: config.portalJobsUrl, token: config.portalServiceToken, fetchImpl })
    : null;

  function requirePortal() {
    if (!portal) throw apiError(503, 'PORTAL_OFF', 'Сервис заданий не подключён.');
  }

  function rejectCard(body) {
    for (const key of Object.keys(body || {})) {
      if (isCardKey(key)) throw apiError(400, 'CARD_REFUSED', 'Номер карты в CRM не сохраняется.');
    }
  }

  // Клиент для новой установки: явный customerId, иначе тот же клиент по почте (главный признак), иначе новый.
  // site=true — путь с сайта: архивный клиент с той же почтой возвращается из архива сам (новый заказ), сотруднику — 409.
  function resolveCustomer({ customerId, email, name, site = false, actor = 'crm' }) {
    if (customerId != null && customerId !== '' && customerId !== 0) {
      const id = Number(customerId);
      const row = Number.isInteger(id) && id > 0 ? db.prepare('SELECT id, archived_at AS archivedAt FROM portal_customers WHERE id=?').get(id) : null;
      if (!row) throw apiError(404, 'UNKNOWN_CUSTOMER', 'Клиент не найден.');
      if (row.archivedAt) throw apiError(409, 'CUSTOMER_ARCHIVED', 'Клиент в архиве. Сначала администратор возвращает его из архива.');
      return row.id;
    }
    const title = String(name || '').trim().slice(0, 120);
    const mail = String(email || '').trim();
    if (mail) {
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(mail) || mail.length > 200) throw apiError(400, 'BAD_EMAIL', 'Некорректная электронная почта.');
      const found = db.prepare('SELECT id, name, archived_at AS archivedAt FROM portal_customers WHERE lower(email)=lower(?) ORDER BY id LIMIT 1').get(mail);
      if (found) {
        if (found.archivedAt) {
          if (!site) throw apiError(409, 'CUSTOMER_ARCHIVED', 'Клиент с этой почтой в архиве. Сначала администратор возвращает его из архива.');
          db.prepare("UPDATE portal_customers SET archived_at=NULL, archived_by=NULL, archive_reason='' WHERE id=?").run(found.id);
          journal(null, 'customer_unarchived', '', actor, { by: 'new_order' }, found.id);
        }
        // Имя уже известного клиента повторный заказ не переписывает; заполняем только пустое.
        if (title && !String(found.name || '').trim()) db.prepare('UPDATE portal_customers SET name=? WHERE id=?').run(title, found.id);
        return found.id;
      }
      return Number(db.prepare('INSERT INTO portal_customers (name, email, created_at) VALUES (?, ?, ?)').run(title || mail, mail, now()).lastInsertRowid);
    }
    if (!title) throw apiError(400, 'BAD_NAME', 'Нужно имя клиента.');
    return Number(db.prepare('INSERT INTO portal_customers (name, created_at) VALUES (?, ?)').run(title, now()).lastInsertRowid);
  }

  function rememberCustomer(name, email) {
    return resolveCustomer({ email, name, site: true, actor: 'site' });
  }

  // Архивная установка — только чтение.
  function notArchived(id) {
    const row = db.prepare('SELECT archived_at AS archivedAt FROM portal_installations WHERE id=?').get(String(id || ''));
    if (row?.archivedAt) throw apiError(409, 'ARCHIVED_READONLY', 'Установка в архиве: сначала верните её из архива.');
  }

  function fail(err) {
    const code = err.code || 'PORTAL_FAILED';
    throw apiError(err.status || 502, code, TEXT[code] || 'Установщик не принял действие.');
  }

  const FOLLOW = new Set(['awaiting_server', 'creating', 'awaiting_ssh', 'awaiting_bot_token', 'awaiting_admin', 'no_server', 'no_model', 'no_bot', 'hoster_error', 'failed', 'ready', 'no_auth']);
  const SRV_FOLLOWABLE = new Set(['new', 'creating', 'queued', 'waiting', 'awaiting_ssh', 'awaiting_server', 'awaiting_bot_token', 'awaiting_admin', 'ready', 'failed', 'hoster_error', 'no_server', 'no_model', 'no_bot', 'no_auth']);

  function setCard(row, status, blocker) {
    db.prepare('UPDATE portal_installations SET status=?, blocker=? WHERE id=?').run(status, blocker, row.id);
    row.status = status;
    row.blocker = blocker;
  }

  function followInstaller(row, item) {
    const tech = item.status || '';
    // deleted, server_gone и refunded из Портала доходят до любой карточки (site_ и srv_), в том числе поверх active
    // и delete_queued. Закрытые вручную (closed, revoked) не трогаем. Раньше карточка навсегда оставалась «Удаление в очереди».
    if (INSTALLER_STICKY.has(tech)) {
      if (row.status !== tech && !['closed', 'revoked', 'invite_expired'].includes(row.status)) setCard(row, tech, item.error || '');
      return;
    }
    // Нет авторизации агента у работающей установки — видно и на карточке.
    if (tech === 'no_auth' && ['active', 'ready', 'awaiting_admin'].includes(row.status)) {
      if (row.status !== 'no_auth' || (row.blocker || '') !== (item.error || '')) setCard(row, 'no_auth', item.error || '');
      return;
    }
    if (row.status === 'no_auth' && tech === 'ready' && row.periodEnd) {
      setCard(row, 'active', '');
      return;
    }
    const isSite = String(row.id).startsWith('site_');
    if (row.status === 'active' || row.status === 'refunded' || row.status === 'lead') return;
    if (!isSite && !SRV_FOLLOWABLE.has(row.status)) return;
    let next = item.status || '';
    if (item.origin === 'site' && next === 'ready' && item.botInstalled !== true) next = 'awaiting_bot_token';
    // Бот стоит и срок тарифа открыт — карточка сама переходит в active.
    if (next === 'ready' && row.periodEnd) next = 'active';
    const error = item.error || '';
    if (!FOLLOW.has(next) || (row.status === next && (row.blocker || '') === error)) return;
    db.prepare('UPDATE portal_installations SET status=?, blocker=? WHERE id=?').run(next, error, row.id);
    row.status = next;
    row.blocker = error;
  }

  // detail — короткий JSON без секретов. Клиент берётся по установке, если не передан явно.
  function journal(installationId, jobType, jobId, actor, detail = null, customerId = null) {
    const owner = customerId || (installationId
      ? db.prepare('SELECT customer_id AS customerId FROM portal_installations WHERE id=?').get(installationId)?.customerId
      : null) || null;
    db.prepare(`INSERT INTO portal_journal(installation_id, job_type, job_id, actor, card_payment, created_at, customer_id, detail)
      VALUES(?, ?, ?, ?, 0, ?, ?, ?)`).run(
      installationId || null, jobType, jobId || '', actor || 'crm', now(), owner, detail ? JSON.stringify(detail).slice(0, 1000) : '',
    );
  }

  const desk = {
    // opts.archived — показать и архивные записи (по умолчанию рабочие списки их не видят).
    async list(opts = {}) {
      const customers = db.prepare(`SELECT ${CUSTOMER_COLUMNS} FROM portal_customers ORDER BY id DESC`).all().map(customerView);
      const installations = db.prepare(`SELECT ${INSTALLATION_COLUMNS} FROM portal_installations ORDER BY created_at DESC`).all();
      const journalRows = db.prepare(`SELECT id, installation_id AS installationId, job_type AS jobType, job_id AS jobId,
        actor, card_payment AS cardPayment, created_at AS createdAt FROM portal_journal ORDER BY id DESC LIMIT 50`).all();
      const paymentRequests = db.prepare('SELECT id, name, body, actor, created_at AS createdAt FROM portal_payment_requests ORDER BY id DESC LIMIT 50').all();
      let installerError = '';
      let latestCoreVersion = null;
      let notices = [];
      let subscriptions = null;
      if (portal) {
        try {
          const result = await portal.notices();
          notices = result.notices || [];
          if (Array.isArray(result.subscriptions)) {
            subscriptions = new Map(result.subscriptions.map(sub => [sub.installation_id, sub]));
          }
        } catch { /* Карточки доступны и без журнала Портала. */ }
      }
      if (portal) {
        try {
          const remote = await portal.installations();
          latestCoreVersion = remote.latestCoreVersion || (remote.installations || []).find((i) => i.latestCoreVersion)?.latestCoreVersion || null;
          for (const item of remote.installations || []) {
            const row = installations.find((entry) => entry.id === item.id);
            if (row) {
              row.installer = item;
              followInstaller(row, item);
            } else {
              installations.push({
                id: item.id, customerId: 0, tariffId: '', periodEnd: '', status: item.status, blocker: item.error || '', createdAt: '',
                archivedAt: item.archivedAt || null, archivedBy: item.archivedBy || null, archiveReason: item.archiveReason || '', closedReason: '',
                installer: item,
              });
            }
          }
        } catch (err) {
          installerError = TEXT[err.code] || '';
        }
      }
      for (const row of installations) {
        row.notices = notices.filter((item) => item.installation_id === row.id).map((item) => ({
          kind: item.kind,
          mark: item.mark,
          tariffId: item.tariff_id || '',
          periodEnd: item.period_end || '',
        }));
        const changed = [...row.notices].reverse().find((item) => item.kind === 'subscription' && item.tariffId);
        if (!changed || !row.customerId) continue;
        let sub;
        if (subscriptions) {
          sub = subscriptions.get(row.id);
        } else {
          // Старый Портал возвращает только журнал. Сверяем расхождения по месту.
          if (changed.tariffId === row.tariffId && changed.periodEnd === row.periodEnd) continue;
          try { sub = await portal.subscription(row.id); } catch { continue; }
        }
        if (!sub?.tariff_id) continue;
        const periodEnd = sub.period_end || '';
        const status = row.status === 'refunded' ? 'active' : row.status;
        if (row.tariffId === sub.tariff_id && row.periodEnd === periodEnd && row.status === status) continue;
        // Сверка оплаты могла обновить карточку, пока список ожидал ответа Портала.
        const saved = db.prepare(`UPDATE portal_installations SET tariff_id=?, period_end=?, status=?
          WHERE id=? AND tariff_id=? AND period_end=? AND status=?`).run(
          sub.tariff_id, periodEnd, status, row.id, row.tariffId, row.periodEnd, row.status,
        );
        if (saved.changes) {
          row.tariffId = sub.tariff_id;
          row.periodEnd = periodEnd;
          row.status = status;
        } else {
          Object.assign(row, db.prepare('SELECT tariff_id AS tariffId, period_end AS periodEnd, status FROM portal_installations WHERE id=?').get(row.id));
        }
      }
      const at = now();
      for (const row of installations) {
        row.displayStatus = displayStatus(row, at);
        row.orphan = !row.customerId;
      }
      if (opts.archived) return { customers, installations, journal: journalRows, paymentRequests, installerError };
      return {
        customers: customers.filter((row) => !row.archivedAt),
        installations: installations.filter((row) => !row.archivedAt),
        journal: journalRows,
        paymentRequests,
        installerError,
        latestCoreVersion,
      };
    },

    openCustomer(body) {
      rejectCard(body);
      const title = String(body.name || '').trim().slice(0, 120);
      if (!title) throw apiError(400, 'BAD_NAME', 'Нужно имя клиента.');
      // С почтой — тот же клиент, если он уже есть (existing: true); без почты — новый.
      const mail = String(body.email || '').trim();
      const before = mail ? db.prepare('SELECT id FROM portal_customers WHERE lower(email)=lower(?)').get(mail) : null;
      const customerId = resolveCustomer({ email: mail, name: title, actor: body.actor });
      const telegram = String(body.telegram || '').trim().slice(0, 200).replace(/[\r\n]/g, ' ');
      const phone = String(body.phone || '').trim().slice(0, 50).replace(/[\r\n]/g, ' ');
      if (telegram) db.prepare("UPDATE portal_customers SET telegram=? WHERE id=? AND telegram=''").run(telegram, customerId);
      if (phone) db.prepare("UPDATE portal_customers SET phone=? WHERE id=? AND phone=''").run(phone, customerId);
      if (!before) journal(null, 'customer_created', '', body.actor, null, customerId);
      return { customerId, name: title, existing: Boolean(before) };
    },

    async openInstallation(body) {
      rejectCard(body);
      const owner = { id: resolveCustomer({ customerId: body.customerId, email: body.email, name: body.name, actor: body.actor }) };
      const installationId = `srv_${randomBytes(8).toString('hex')}`;
      db.prepare('INSERT INTO portal_installations(id, customer_id, tariff_id, period_end, status, created_at) VALUES(?, ?, ?, ?, ?, ?)').run(
        installationId, owner.id, '', '', 'new', now(),
      );
      journal(installationId, 'installation', '', body.actor);
      return { installationId, customerId: owner.id, tariffId: '', cardPayment: false };
    },

    async startTariff(body) {
      requirePortal();
      rejectCard(body);
      const id = String(body.installationId || '');
      const tariffId = String(body.tariffId || '');
      if (!TARIFFS.has(tariffId)) throw apiError(400, 'UNKNOWN_TARIFF', TEXT.unknown_tariff);
      const row = db.prepare('SELECT id FROM portal_installations WHERE id=?').get(id);
      if (!row) throw apiError(404, 'UNKNOWN_INSTALLATION', TEXT.not_found);
      notArchived(id);
      let result;
      try {
        result = await portal.grant({
          installation_id: id,
          tariff_id: tariffId,
          term: body.term || 'month',
          until: body.until || '',
          pay: body.pay === true,
        });
      } catch (err) { fail(err); }
      const tariff = result.tariffId || result.tariff_id || '';
      const period = result.periodEnd || result.period_end || '';
      const status = result.status === 'active' ? 'active' : result.status === 'awaiting_payment' ? 'awaiting_payment' : 'waiting';
      db.prepare('UPDATE portal_installations SET tariff_id=?, period_end=?, status=? WHERE id=?').run(
        tariff || tariffId, period, status, id,
      );
      journal(id, 'tariff_grant', '', body.actor);
      return { status, paymentUrl: result.paymentUrl || '', tariffId: tariff, periodEnd: period, cardPayment: false };
    },

    askOtherPayment(body) {
      rejectCard(body);
      const { name, text, actor } = body;
      const title = String(name || '').trim().slice(0, 120);
      const textBody = String(text || '').trim().slice(0, 2000);
      if (!title || !textBody) throw apiError(400, 'BAD_REQUEST', 'Нужны имя и текст запроса.');
      db.prepare('INSERT INTO portal_payment_requests(name, body, actor, created_at) VALUES(?, ?, ?, ?)').run(title, textBody, actor, now());
      return { created: true };
    },

    async updateAllBots(body = {}) {
      requirePortal();
      let remote;
      try { remote = await portal.installer({ action: 'bot_update_all' }); } catch (err) { fail(err); }
      const queued = Array.isArray(remote.queued) ? remote.queued : [];
      for (const item of queued) {
        if (db.prepare('SELECT id FROM portal_installations WHERE id=?').get(item.id)) journal(item.id, 'bot_update', item.intentId || '', body.actor);
      }
      return {
        latestCoreVersion: remote.latestCoreVersion || null,
        queued,
        upToDate: remote.upToDate || [],
        skipped: remote.skipped || [],
        counts: remote.counts || { queued: queued.length, upToDate: (remote.upToDate || []).length, skipped: (remote.skipped || []).length },
      };
    },

    async openServer(body) {
      requirePortal();
      rejectCard(body);
      const action = String(body.action || '');
      if (!['hoster', 'setup', 'migrate'].includes(action)) throw apiError(400, 'BAD_ACTION', TEXT.bad_action);
      // Клиент выбирается до создания сервера: явный customerId, почта или новый по имени.
      const lastCustomer = Number(db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM portal_customers').get().m);
      const ownerId = resolveCustomer({ customerId: body.customerId, email: body.email, name: String(body.name || 'Сервер').trim() || 'Сервер', actor: body.actor });
      // Клиент, заведённый этим запросом, не остаётся пустым, если установка не появилась или уже есть.
      const dropFreshCustomer = () => {
        if (ownerId > lastCustomer) db.prepare('DELETE FROM portal_customers WHERE id=? AND NOT EXISTS (SELECT 1 FROM portal_installations WHERE customer_id=?) AND NOT EXISTS (SELECT 1 FROM portal_journal WHERE customer_id=?)').run(ownerId, ownerId, ownerId);
      };
      let remote;
      try {
        remote = await portal.installer({
          action,
          name: body.name,
          provider: body.provider,
          platformToken: body.platformToken,
          botToken: body.botToken,
          host: body.host,
          port: body.port,
          sshUser: body.sshUser,
          ownerId: body.ownerId,
          shared: body.shared === true,
        });
      } catch (err) { dropFreshCustomer(); fail(err); }
      const installationId = remote.installation.id;
      // Портал узнаёт свой сервер по адресу и перезапускает настройку той же установки (повторная отправка формы).
      const known = db.prepare('SELECT customer_id AS customerId, archived_at AS archivedAt FROM portal_installations WHERE id=?').get(installationId);
      if (known) {
        dropFreshCustomer();
        if (!known.archivedAt) db.prepare("UPDATE portal_installations SET status='creating', blocker='' WHERE id=?").run(installationId);
        journal(installationId, action, remote.intentId, body.actor);
        return { installationId, customerId: known.customerId, tariffId: '', intentId: remote.intentId || '', reused: true };
      }
      db.prepare('INSERT INTO portal_installations(id, customer_id, tariff_id, period_end, status, created_at) VALUES(?, ?, ?, ?, ?, ?)').run(
        installationId, ownerId, '', '', 'creating', now(),
      );
      journal(installationId, action, remote.intentId, body.actor);
      return { installationId, customerId: ownerId, tariffId: '', intentId: remote.intentId || '' };
    },

    async syncPayment(body) {
      requirePortal();
      const id = String(body.installationId || '');
      const row = db.prepare('SELECT id FROM portal_installations WHERE id=?').get(id);
      if (!row) throw apiError(404, 'UNKNOWN_INSTALLATION', 'Установка не найдена.');
      let result;
      try { result = await portal.syncPayment({ installation_id: id }); }
      catch (err) { fail(err); }
      const sub = await portal.subscription(id);
      const inactiveStatus = result.status === 'refunded' ? 'refunded' : 'queued';
      db.prepare('UPDATE portal_installations SET tariff_id=?, period_end=?, status=? WHERE id=?').run(
        sub?.tariff_id || '', sub?.period_end || '', sub?.tariff_id ? 'active' : inactiveStatus, id,
      );
      journal(id, 'tbank_sync', '', body.actor);
      return { status: result.status || 'none', tariffId: sub?.tariff_id || '' };
    },

    async refundPayment(body) {
      requirePortal();
      const id = String(body.installationId || '');
      const row = db.prepare('SELECT id FROM portal_installations WHERE id=?').get(id);
      if (!row) throw apiError(404, 'UNKNOWN_INSTALLATION', 'Установка не найдена.');
      let result;
      const amount = kopecks(body.amount);
      try { result = await portal.refund({ installation_id: id, amount }); }
      catch (err) { fail(err); }
      const sub = result.subscription || await portal.subscription(id);
      db.prepare('UPDATE portal_installations SET tariff_id=?, period_end=?, status=? WHERE id=?').run(
        sub?.tariff_id || '', sub?.period_end || '', sub?.tariff_id ? 'active' : 'refunded', id,
      );
      journal(id, 'tbank_refund', '', body.actor);
      return { status: result.status || 'refunded', tariffId: sub?.tariff_id || '' };
    },

    async unbindCard(body) {
      requirePortal();
      const id = String(body.installationId || '');
      const row = db.prepare('SELECT id FROM portal_installations WHERE id=?').get(id);
      if (!row) throw apiError(404, 'UNKNOWN_INSTALLATION', 'Установка не найдена.');
      try { await portal.unbind({ installation_id: id }); }
      catch (err) { fail(err); }
      journal(id, 'card_unbind', '', body.actor);
      return { forgotten: true };
    },

    async payment(body) {
      requirePortal();
      rejectCard(body);
      const row = db.prepare('SELECT id, tariff_id AS tariffId FROM portal_installations WHERE id=?').get(String(body.installationId || ''));
      if (!row) throw apiError(404, 'UNKNOWN_INSTALLATION', 'Установка не найдена.');
      notArchived(row.id);
      const tariffId = String(body.tariffId || row.tariffId || '');
      if (!TARIFFS.has(tariffId)) throw apiError(400, 'BAD_TARIFF', TEXT.unknown_tariff);
      let link;
      try { link = await portal.pay({ tariff_id: tariffId, installation_id: row.id }); }
      catch (err) { fail(err); }
      journal(row.id, 'tbank_sandbox', '', body.actor);
      return { paymentUrl: link.paymentUrl, sandbox: link.sandbox === true };
    },

    // Ключ Портала для «Своего сервера» и переноса: оператор добавляет его в authorized_keys пользователя SSH.
    // Тот же ключ, что сайт показывает клиенту (hostOffer). Ответ: { username, publicKey, command, script, sudo }.
    async accessScript(user) {
      requirePortal();
      const username = sshLogin(user);
      if (!username) throw apiError(400, 'bad_user', TEXT.bad_user);
      let result;
      try { result = await portal.accessScript(username); } catch (err) { fail(err); }
      const script = String(result?.script || '');
      const publicKey = String(result?.public_key || '').trim() || keyFromScript(script);
      if (!publicKey) throw apiError(503, 'no_key', TEXT.no_key);
      return { username, publicKey, command: keyCommand(publicKey), script, sudo: username !== 'root' };
    },

    async act(body) {
      requirePortal();
      rejectCard(body);
      const id = String(body.installationId || '');
      const type = String(body.type || '');
      const row = db.prepare('SELECT id FROM portal_installations WHERE id=?').get(id);
      if (!row) throw apiError(404, 'UNKNOWN_INSTALLATION', 'Установка не найдена.');
      if (type !== 'status') notArchived(id);
      const allowed = new Set(['status', 'bot_update', 'system_reinstall', 'bot_install', 'bot_reinstall', 'change_token', 'change_admin', 'bot_remove', 'server_delete', 'drop_admin_key', 'data_wipe', 'server_recreate', 'backup_restore', 'server_stop', 'server_start']);
      if (!allowed.has(type)) throw apiError(400, 'BAD_JOB', TEXT.bad_action);
      const wipe = type === 'bot_reinstall' && body.reinstall === 'wipe';
      if ((CONFIRM.has(type) || wipe) && body.confirm !== true) throw apiError(400, 'CONFIRM_REQUIRED', TEXT.confirm_required);
      let posted = null;
      if (JOB_ACTIONS.has(type)) {
        posted = await portal.enqueue({
          type,
          installation_id: id,
          source: 'manual',
          actor: body.actor,
          confirm: body.confirm === true,
          payload: type === 'bot_reinstall'
            ? { reinstall: body.reinstall === 'wipe' ? 'wipe' : 'keep' }
            : type === 'backup_restore'
              ? { kind: body.kind, storage: body.storage || 'local', stamp: body.stamp || '' }
              : {},
        });
      }
      let remote;
      try {
        remote = await portal.installer({
          action: type,
          installationId: id,
          confirm: body.confirm === true,
          botToken: body.botToken,
          adminId: body.adminId,
          reinstall: body.reinstall,
          kind: body.kind,
          storage: body.storage,
          stamp: body.stamp,
        });
      } catch (err) { fail(err); }
      if (type !== 'status') journal(id, type, posted?.job?.id || remote.intentId || '', body.actor);
      if (type === 'server_delete') db.prepare("UPDATE portal_installations SET status='delete_queued' WHERE id=?").run(id);
      return {
        jobType: type,
        cardPayment: posted?.job?.card_payment === true,
        installation: remote.installation || null,
        intentId: remote.intentId || '',
      };
    },

    async openSiteOrder(body, external = false) {
      if (external && (!/^[A-Z]{3}$/.test(body.currency) || body.currency === 'RUB' ||
          !Number.isFinite(body.amount) || body.amount <= 0)) {
        throw apiError(400, 'BAD_EXTERNAL_PRICE', 'Некорректная сумма или валюта.');
      }
      rejectCard(body);
      const name = String(body.name || '').trim();
      let contact = String(body.contact || '').trim();
      const telegram = String(body.telegram || '').trim();
      const kind = body.kind === 'business' ? 'business' : body.kind === 'appeal' ? 'appeal' : 'payment';
      const tariffId = String(body.tariffId || '');
      if (!name || name.length > 120) throw apiError(400, 'BAD_NAME', 'Нужно имя.');
      if (kind === 'payment' || kind === 'appeal') {
        const email = String(body.email || '').trim();
        const mail = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ? email : contact;
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(mail) || mail.length > 200) {
          throw apiError(400, 'BAD_EMAIL', 'Нужна электронная почта.');
        }
        if (kind === 'payment' && (telegram.length > 200 || /[\r\n]/.test(telegram))) {
          throw apiError(400, 'BAD_TELEGRAM', 'Некорректный Telegram.');
        }
        contact = mail;
      } else if (!contact || contact.length > 200) {
        throw apiError(400, 'BAD_CONTACT', 'Нужен контакт.');
      }
      if (kind !== 'appeal' && (body.offerAccepted !== true || body.privacyAccepted !== true)) {
        throw apiError(400, 'CONSENT_REQUIRED', 'Нужны оферта и политика.');
      }
      if (kind === 'payment' && !TARIFFS.has(tariffId)) throw apiError(400, 'UNKNOWN_TARIFF', TEXT.unknown_tariff);
      const submittedNote = String(body.note || '').trim();
      // The public site's entire JSON request is limited to 8000 bytes.
      if (kind === 'appeal' && Buffer.byteLength(submittedNote, 'utf8') > 8000) {
        throw apiError(400, 'NOTE_TOO_LONG', 'Слишком длинный текст обращения.');
      }
      // «Для бизнеса»: описание текущей ситуации и задач обязательно, до 4000 символов.
      if (kind === 'business' && !submittedNote) throw apiError(400, 'NOTE_REQUIRED', 'Опишите текущую ситуацию и задачи.');
      if (kind === 'business' && submittedNote.length > 4000) throw apiError(400, 'NOTE_TOO_LONG', 'Описание слишком длинное: не больше 4000 символов.');
      const note = kind === 'appeal' ? submittedNote : kind === 'business' ? submittedNote : submittedNote.slice(0, 500);
      // Заявка для бизнеса с почтой в контакте попадает к тому же клиенту; иначе — новый клиент.
      const businessMail = kind === 'business' && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(contact) && contact.length <= 200 ? contact : '';
      const customerId = kind === 'business' && !businessMail
        ? Number(db.prepare('INSERT INTO portal_customers (name, created_at) VALUES (?, ?)').run(name, now()).lastInsertRowid)
        : rememberCustomer(name, businessMail || contact);
      if (kind === 'payment' && telegram) db.prepare("UPDATE portal_customers SET telegram=? WHERE id=? AND telegram=''").run(telegram, customerId);
      const installationId = `site_${randomBytes(8).toString('hex')}`;
      const status = kind === 'payment' ? 'awaiting_payment' : 'lead';
      const reserveRef = kind === 'payment' ? cleanRef(body.ref) : '';
      db.prepare(`INSERT INTO portal_installations
        (id, customer_id, tariff_id, period_end, status, reserve_ref, created_at) VALUES (?, ?, ?, '', ?, ?, ?)`).run(
        installationId, customerId, kind === 'payment' ? tariffId : '', status, reserveRef, now(),
      );
      const requestBody = [
        kind === 'business' ? 'Заявка с сайта, для бизнеса' : kind === 'appeal' ? 'Обращение: возврат или отмена подписки' : `Заявка на оплату тарифа ${tariffId}`,
        kind === 'payment'
          ? (body.subscriptionAccepted === true
            ? 'Согласие на подписку: ежемесячное списание подтверждено плательщиком.'
            : 'Подписка не выбрана: платёж разовый, карта не сохраняется.')
          : '',
        external ? `Внешняя оплата: ${body.amount} ${body.currency}. Оферта и политика приняты.` : '',
        kind === 'business' ? `Контакт: ${contact}` : `Почта: ${contact}`,
        kind === 'payment' && telegram ? `Telegram: ${telegram}` : '',
        `Установка: ${installationId}`,
        reserveRef ? `Код брони сервера: ${reserveRef.slice(0, 6)}…` : '',
        note ? `${kind === 'business' ? 'Описание текущей ситуации и задач' : 'Комментарий'}: ${note}` : '',
      ].filter(Boolean).join('\n');
      const request = db.prepare('INSERT INTO portal_payment_requests (name, body, actor, created_at) VALUES (?, ?, ?, ?)').run(
        name, requestBody, 'site', now(),
      );
      journal(installationId, 'site_order', String(request.lastInsertRowid), 'site');
      let paymentUrl = '';
      let bank = 'off';
      if (kind === 'payment' && !external && portal) {
        try {
          const link = await portal.pay({
            tariff_id: tariffId,
            installation_id: installationId,
            recurrent: body.subscriptionAccepted === true,
            defer: true,
            days: 30,
            contact: contact,
            ...(reserveRef ? { reserve_ref: reserveRef } : {}),
            success_url: config.sitePublicUrl ? `${config.sitePublicUrl}/success?id=${installationId}` : '',
            fail_url: config.sitePublicUrl ? `${config.sitePublicUrl}/error?id=${installationId}` : '',
          });
          paymentUrl = link.paymentUrl || '';
          bank = link.sandbox ? 'sandbox' : 'live';
        } catch (err) {
          bank = err.code || 'portal_failed';
        }
      }
      return { installationId, requestId: Number(request.lastInsertRowid), status, paymentUrl, bank };
    },

    // Пулы Портала: сводка, пополнение, освобождение и удаление свободных записей. Секреты Портал не отдаёт.
    async pools() {
      requirePortal();
      try { return await portal.pools(); } catch (err) { fail(err); }
    },

    async poolList(kind) {
      requirePortal();
      if (!POOL_KINDS.has(kind)) throw apiError(400, 'BAD_POOL', TEXT.bad_pool);
      try { return await portal.poolList(kind); } catch (err) { fail(err); }
    },

    async poolAdd(kind, body) {
      requirePortal();
      if (!POOL_KINDS.has(kind)) throw apiError(400, 'BAD_POOL', TEXT.bad_pool);
      const { actor, ...fields } = body || {};
      let result;
      try { result = await portal.poolAdd(kind, fields); } catch (err) { fail(err); }
      journal('', 'pool_add', kind + ':' + (result?.id || ''), actor || 'crm');
      return result;
    },

    async poolChange(action, body) {
      requirePortal();
      if (!POOL_KINDS.has(body?.kind)) throw apiError(400, 'BAD_POOL', TEXT.bad_pool);
      const payload = action === 'remove'
        ? { kind: body.kind, id: String(body.id || '') }
        : { kind: body.kind, installation_id: String(body.installationId || body.installation_id || '') };
      let result;
      try { result = action === 'remove' ? await portal.poolRemove(payload) : await portal.poolRelease(payload); }
      catch (err) { fail(err); }
      journal(payload.installation_id || '', 'pool_' + action, body.kind + ':' + (payload.id || ''), body.actor || 'crm');
      return result;
    },

    async poolPlatform(body) {
      requirePortal();
      try {
        if (body === undefined) return await portal.poolPlatform();
        if (body === null) return await portal.clearPoolPlatform();
        return await portal.setPoolPlatform({ provider: body.provider, token: body.token, mode: body.mode });
      } catch (err) { fail(err); }
    },

    // Бронь сервера пула под ссылку клиента — то же, что bin/ref-link.mjs в Портале, но из CRM.
    // Без force — только свободный сервер без чужой брони. Код r-… кладётся на сервер как tag:<код>.
    async reserveServer(body) {
      requirePortal();
      const serverId = String(body?.serverId || '').trim();
      if (!serverId) throw apiError(400, 'BAD_SERVER', 'Нужен сервер пула.');
      let list;
      try { list = await portal.poolList('servers'); } catch (err) { fail(err); }
      const server = (list?.records || []).find((row) => String(row.id) === serverId);
      if (!server) throw apiError(404, 'UNKNOWN_SERVER', 'Сервер не найден в пуле.');
      if (server.status !== 'free') throw apiError(409, 'SERVER_BUSY', 'Сервер занят: бронь выдаётся только свободному серверу.');
      if (server.reserved_for && body.force !== true) {
        throw apiError(409, 'SERVER_RESERVED', 'На сервере уже есть бронь. Заменить её можно только с подтверждением.');
      }
      const code = newRefCode();
      try { await portal.reserveServer({ id: server.id, reserved_for: 'tag:' + code }); } catch (err) { fail(err); }
      journal('', 'ref_reserved', String(server.id), body.actor || 'crm');
      const plan = TARIFFS.has(body.plan) ? body.plan : 'max';
      let url = '';
      if (config.sitePublicUrl) {
        const link = new URL('/', config.sitePublicUrl);
        link.searchParams.set('ref', code);
        link.searchParams.set('plan', plan);
        url = link.href;
      }
      return { serverId: server.id, host: server.host || '', code, url };
    },

    async dropReserve(body) {
      requirePortal();
      const serverId = String(body?.serverId || '').trim();
      if (!serverId) throw apiError(400, 'BAD_SERVER', 'Нужен сервер пула.');
      try { await portal.reserveServer({ id: serverId, reserved_for: null }); } catch (err) { fail(err); }
      journal('', 'ref_dropped', serverId, body.actor || 'crm');
      return { serverId, dropped: true };
    },

    // Авторизации агентов (cursor, grok, codex, claude) в хранилище Портала. Содержимое файлов в CRM не хранится
    // и в ответах не возвращается: только метаданные и отпечаток.
    async auths() {
      requirePortal();
      try { return await portal.auths(); } catch (err) { fail(err); }
    },

    async authAdd(body) {
      requirePortal();
      const agent = String(body?.agent || '');
      const files = Array.isArray(body?.files) ? body.files.map((file) => ({ path: String(file?.path || ''), content_b64: String(file?.content_b64 || '') })) : [];
      const label = String(body?.label || '').trim().slice(0, 120);
      let added;
      try { added = await portal.authAdd({ agent, label, files }); } catch (err) { fail(err); }
      journal('', 'auth_add', agent + ':' + (added?.id || ''), body.actor || 'crm');
      return added;
    },

    async authChange(action, body) {
      requirePortal();
      const id = String(body?.id || '');
      if (!/^auth_[A-Za-z0-9_-]{4,64}$/.test(id)) throw apiError(404, 'UNKNOWN_AUTH', 'Авторизация не найдена.');
      let result;
      try {
        result = action === 'remove' ? await portal.authRemove({ id }) : await portal.authRelease({ id, force: body.force === true });
      } catch (err) { fail(err); }
      journal(result?.installation_id || '', 'auth_' + action, id, body.actor || 'crm');
      return result;
    },

    // Токены Портала (замена bin/tokens.mjs). Открытый токен возвращается только при выпуске.
    async tokens() {
      requirePortal();
      try { return await portal.tokens(); } catch (err) { fail(err); }
    },

    async tokenIssue(body) {
      requirePortal();
      const payload = { tg_user_id: Number(body?.tgUserId), kind: String(body?.kind || 'install_box') };
      if (Array.isArray(body?.scopes) && body.scopes.length) payload.scopes = body.scopes.map(String);
      let result;
      try { result = await portal.tokenIssue(payload); } catch (err) { fail(err); }
      journal('', 'token_issue', String(result?.meta?.token_id || ''), body.actor || 'crm');
      return result;
    },

    async tokenRevoke(body) {
      requirePortal();
      const tokenId = String(body?.tokenId || '');
      let result;
      try { result = await portal.tokenRevoke({ token_id: tokenId }); } catch (err) { fail(err); }
      journal('', 'token_revoke', tokenId, body.actor || 'crm');
      return result;
    },

    // Заказ не в рублях оплачен вне банка. Сотрудник подтверждает оплату — Портал запускает ту же установку.
    async confirmExternalOrder(body) {
      requirePortal();
      rejectCard(body);
      const id = String(body.installationId || '');
      const row = db.prepare(`SELECT i.id, i.tariff_id, i.reserve_ref AS reserveRef, COALESCE(c.email, '') AS email
        FROM portal_installations i LEFT JOIN portal_customers c ON c.id=i.customer_id WHERE i.id=?`).get(id);
      if (!row) throw apiError(404, 'UNKNOWN_INSTALLATION', TEXT.not_found);
      if (!TARIFFS.has(row.tariff_id)) throw apiError(400, 'UNKNOWN_TARIFF', TEXT.unknown_tariff);
      let result;
      try { result = await portal.confirmExternal({ installation_id: id, tariff_id: row.tariff_id, ...(row.reserveRef ? { reserve_ref: row.reserveRef } : {}), ...(row.email ? { contact: row.email } : {}) }); }
      catch (err) { fail(err); }
      const status = result.provision?.status || 'paid';
      db.prepare('UPDATE portal_installations SET status=?, blocker=? WHERE id=?').run(status, result.provision?.error || '', id);
      journal(id, 'external_paid', '', body.actor || 'crm');
      return { installationId: id, status, tariffId: row.tariff_id, missing: result.provision?.missing || [] };
    },

    async syncSiteOrder(body) {
      const id = String(body.installationId || '');
      const row = db.prepare('SELECT id, status, tariff_id FROM portal_installations WHERE id=?').get(id);
      if (!row) throw apiError(404, 'UNKNOWN_INSTALLATION', TEXT.not_found);
      if (row.status === 'lead') return { installationId: id, status: row.status, automation: false };
      if (row.status === 'invited') {
        const invite = db.prepare('SELECT used_at, form_until FROM portal_invites WHERE installation_id=?').get(id);
        const open = invite?.used_at && invite.form_until > now();
        return { installationId: id, status: open ? 'awaiting_contact' : 'invite_expired', tariffId: row.tariff_id, automation: false };
      }
      if (!portal) return { installationId: id, status: row.status, automation: false };
      let result;
      try { result = await portal.syncPayment({ installation_id: id }); }
      catch (err) { fail(err); }
      if (result.status === 'refunded') {
        const sub = result.subscription;
        db.prepare('UPDATE portal_installations SET status=?, tariff_id=?, period_end=? WHERE id=?').run(
          sub?.tariff_id ? 'active' : 'refunded', sub?.tariff_id || row.tariff_id, sub?.period_end || '', id,
        );
        return { installationId: id, status: 'refunded', automation: false };
      }
      const confirmed = result.status === 'confirmed' || Boolean(result.subscription?.tariff_id);
      if (confirmed) {
        const tariff = result.subscription?.tariff_id || row.tariff_id;
        const period = result.subscription?.period_end || '';
        const status = result.provision?.status || 'paid';
        const blocker = result.provision?.error || '';
        // Сайту нужен ready (ссылка запуска бота), карточке — active, когда срок уже открыт.
        const cardStatus = status === 'ready' && period ? 'active' : status;
        db.prepare('UPDATE portal_installations SET status=?, tariff_id=?, period_end=?, blocker=? WHERE id=?').run(
          cardStatus, tariff, period, blocker, id,
        );
        journal(id, 'payment_confirmed', '', 'site');
        const view = result.provision || {};
        return {
          installationId: id, status, blocker, missing: view.missing || [], tariffId: tariff, automation: true,
          botUsername: view.bot_username || '', botLink: view.bot_link || '', startLink: view.start_link || '',
        };
      }
      if (result.status === 'failed') {
        db.prepare("UPDATE portal_installations SET status='payment_failed' WHERE id=?").run(id);
        return { installationId: id, status: 'payment_failed', automation: false };
      }
      return { installationId: id, status: row.status, automation: false };
    },

    async submitHostToken(body) {
      requirePortal();
      const id = String(body.installationId || '');
      const row = db.prepare('SELECT id FROM portal_installations WHERE id=?').get(id);
      if (!row) throw apiError(404, 'UNKNOWN_INSTALLATION', TEXT.not_found);
      const token = String(body.token || '');
      let result;
      try { result = await portal.hostToken({ installation_id: id, token }); }
      catch (err) { fail(err); }
      db.prepare('UPDATE portal_installations SET status=?, blocker=? WHERE id=?').run(
        result.status || 'hoster_error', result.error || '', id,
      );
      journal(id, 'host_token', '', 'site');
      return { installationId: id, status: result.status || '', blocker: result.error || '', missing: result.missing || [] };
    },

    async hostOffer(body) {
      requirePortal();
      const id = String(body.installationId || '');
      const row = db.prepare('SELECT id FROM portal_installations WHERE id=?').get(id);
      if (!row) throw apiError(404, 'UNKNOWN_INSTALLATION', TEXT.not_found);
      let result;
      try { result = await portal.hostOffer({ installation_id: id }); }
      catch (err) { fail(err); }
      return { installationId: id, publicKey: result.publicKey || '', command: result.command || '' };
    },

    async submitHostAddress(body) {
      requirePortal();
      const id = String(body.installationId || '');
      const row = db.prepare('SELECT id FROM portal_installations WHERE id=?').get(id);
      if (!row) throw apiError(404, 'UNKNOWN_INSTALLATION', TEXT.not_found);
      let result;
      try { result = await portal.hostAddress({ installation_id: id, host: body.host, ssh_user: body.sshUser }); }
      catch (err) { fail(err); }
      db.prepare('UPDATE portal_installations SET status=?, blocker=? WHERE id=?').run(
        result.status || 'creating', result.error || '', id,
      );
      journal(id, 'host_address', '', 'site');
      return { installationId: id, status: result.status || '', blocker: result.error || '', missing: result.missing || [] };
    },

    // Ссылка-приглашение для оплаты вне сайта. Создаётся пустая персона с предложенным тарифом, токен виден один раз.
    // Удаление тестовых данных (e2e и проверки после деплоя): только установка с почтой e2e+<код>@example.com
    // или приглашение с заметкой, начинающейся с TEST. Удаляет установку, её приглашение, журнал, заявку
    // и персону, если других установок у неё нет. Боевые записи отказом 409 не трогаются.
    purgeTestInstallation(body) {
      const id = String(body.installationId || '');
      const row = db.prepare(`SELECT i.id, i.customer_id AS customerId, COALESCE(c.email, '') AS email
        FROM portal_installations i LEFT JOIN portal_customers c ON c.id=i.customer_id WHERE i.id=?`).get(id);
      if (!row) throw apiError(404, 'UNKNOWN_INSTALLATION', TEXT.not_found);
      const invite = db.prepare('SELECT note FROM portal_invites WHERE installation_id=?').get(id);
      const isTest = TEST_EMAIL.test(row.email) || /^TEST(\s|$)/.test(String(invite?.note || ''));
      if (!isTest) throw apiError(409, 'NOT_TEST_DATA', 'Это не тестовая установка.');
      const out = { installationId: id, invites: 0, journal: 0, requests: 0, customer: false };
      db.exec('BEGIN');
      try {
        out.invites = Number(db.prepare('DELETE FROM portal_invites WHERE installation_id=?').run(id).changes);
        out.journal = Number(db.prepare('DELETE FROM portal_journal WHERE installation_id=?').run(id).changes);
        out.requests = Number(db.prepare("DELETE FROM portal_payment_requests WHERE body LIKE ? ESCAPE '\\'").run('%Установка: ' + id.replace(/[\\%_]/g, (ch) => '\\' + ch) + '%').changes);
        db.prepare('DELETE FROM portal_installations WHERE id=?').run(id);
        const left = db.prepare('SELECT COUNT(*) AS n FROM portal_installations WHERE customer_id=?').get(row.customerId);
        if (!Number(left?.n)) out.customer = Number(db.prepare('DELETE FROM portal_customers WHERE id=?').run(row.customerId).changes) > 0;
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      return { purged: true, ...out };
    },

    createInvite(body) {
      rejectCard(body);
      const tariffId = String(body.tariffId || '');
      if (!TARIFFS.has(tariffId)) throw apiError(400, 'UNKNOWN_TARIFF', TEXT.unknown_tariff);
      const note = String(body.note || '').trim().slice(0, 100);
      let ref = '';
      if (body.ref) {
        ref = cleanRef(body.ref);
        if (!ref) throw apiError(400, 'BAD_REF', 'Код брони сервера должен быть вида r-… (bin/ref-link.mjs).');
      }
      const days = body.days == null || body.days === '' ? inviteTtlDays : Number(body.days);
      if (!Number.isFinite(days) || days < 1 || days > 90) throw apiError(400, 'BAD_DAYS', 'Срок ссылки: от 1 до 90 суток.');
      const created = now();
      const expiresAt = plusMs(created, days * 86400000);
      const installationId = `site_${randomBytes(8).toString('hex')}`;
      const token = randomBytes(32).toString('base64url');
      // Ссылка для известного клиента (customerId или почта) — сразу у него; иначе временная персона «Приглашение…».
      const ownerId = (body.customerId != null && body.customerId !== '') || body.email
        ? resolveCustomer({ customerId: body.customerId, email: body.email, name: body.name, actor: body.actor })
        : Number(db.prepare("INSERT INTO portal_customers(name, email, created_at) VALUES(?, '', ?)").run(
          note ? `Приглашение: ${note}` : 'Приглашение', created,
        ).lastInsertRowid);
      db.prepare(`INSERT INTO portal_installations(id, customer_id, tariff_id, period_end, status, reserve_ref, created_at)
        VALUES(?, ?, ?, '', 'invited', ?, ?)`).run(installationId, ownerId, tariffId, ref, created);
      const invite = db.prepare(`INSERT INTO portal_invites(token_hash, installation_id, tariff_id, reserve_ref, note, created_by, created_at, expires_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?)`).run(tokenHash(token), installationId, tariffId, ref, note, String(body.actor || 'crm'), created, expiresAt);
      journal(installationId, 'invite_created', String(invite.lastInsertRowid), body.actor || 'crm');
      const site = config.sitePublicUrl || '';
      return {
        inviteId: Number(invite.lastInsertRowid), installationId, customerId: ownerId, tariffId, expiresAt, reserved: Boolean(ref),
        path: '/invite/' + token, url: site ? site + '/invite/' + token : '',
      };
    },

    listInvites() {
      const at = now();
      return db.prepare(`SELECT id, installation_id AS installationId, tariff_id AS tariffId, note, reserve_ref <> '' AS reserved,
        created_by AS createdBy, created_at AS createdAt, expires_at AS expiresAt, used_at AS usedAt, form_until AS formUntil,
        completed_at AS completedAt, revoked_at AS revokedAt FROM portal_invites ORDER BY id DESC LIMIT 200`).all().map((row) => ({
        ...row,
        reserved: row.reserved === 1,
        state: row.completedAt ? 'completed' : row.revokedAt ? 'revoked'
          : row.usedAt ? (row.formUntil > at ? 'filling' : 'form_expired')
            : row.expiresAt > at ? 'open' : 'expired',
      }));
    },

    revokeInvite(body) {
      const id = Number(body.id);
      const row = Number.isInteger(id) ? db.prepare('SELECT id, installation_id AS installationId, completed_at AS completedAt, revoked_at AS revokedAt FROM portal_invites WHERE id=?').get(id) : null;
      if (!row) throw apiError(404, 'UNKNOWN_INVITE', 'Приглашение не найдено.');
      if (row.completedAt) throw apiError(409, 'INVITE_COMPLETED', 'Анкета уже заполнена, ссылку не отозвать.');
      if (!row.revokedAt) {
        db.prepare('UPDATE portal_invites SET revoked_at=? WHERE id=?').run(now(), id);
        db.prepare("UPDATE portal_installations SET status='revoked' WHERE id=? AND status='invited'").run(row.installationId);
        journal(row.installationId, 'invite_revoked', String(id), body.actor || 'crm');
      }
      return { id, revoked: true };
    },

    // Открытие ссылки гасит токен. Один и тот же ответ на любую причину отказа: по нему нельзя перебирать токены.
    openInvite(body) {
      const invalid = () => apiError(404, 'INVITE_INVALID', 'Ссылка недействительна или уже использована.');
      const token = String(body.token || '');
      if (!INVITE_TOKEN.test(token)) throw invalid();
      const row = db.prepare('SELECT id, installation_id AS installationId, tariff_id AS tariffId FROM portal_invites WHERE token_hash=?').get(tokenHash(token));
      if (!row) throw invalid();
      const at = now();
      const used = db.prepare(`UPDATE portal_invites SET used_at=?, form_until=? WHERE id=? AND used_at IS NULL AND revoked_at IS NULL
        AND completed_at IS NULL AND expires_at>?`).run(at, plusMs(at, INVITE_FORM_HOURS * 3600000), row.id, at);
      if (!used.changes) throw invalid();
      journal(row.installationId, 'invite_opened', String(row.id), 'site');
      return { installationId: row.installationId, tariffId: row.tariffId };
    },

    // Анкета по приглашению: заполняет пустую персону и подтверждает внешнюю оплату в Портале, дальше обычная установка.
    async submitInviteContact(body) {
      requirePortal();
      rejectCard(body);
      const id = String(body.installationId || '');
      const invite = db.prepare(`SELECT id, tariff_id AS tariffId, reserve_ref AS reserveRef, note, used_at AS usedAt, form_until AS formUntil,
        completed_at AS completedAt, revoked_at AS revokedAt FROM portal_invites WHERE installation_id=?`).get(id);
      const gone = () => apiError(410, 'INVITE_EXPIRED', 'Ссылка устарела. Попросите новую.');
      if (!invite || invite.revokedAt || invite.completedAt || !invite.usedAt || invite.formUntil <= now()) throw gone();
      const name = String(body.name || '').trim();
      const email = String(body.email || '').trim();
      const telegram = String(body.telegram || '').trim();
      if (!name || name.length > 120) throw apiError(400, 'BAD_NAME', 'Нужно имя.');
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 200) throw apiError(400, 'BAD_EMAIL', 'Нужна электронная почта.');
      if (telegram.length > 200 || /[\r\n]/.test(telegram)) throw apiError(400, 'BAD_TELEGRAM', 'Некорректный Telegram.');
      if (body.offerAccepted !== true || body.privacyAccepted !== true) throw apiError(400, 'CONSENT_REQUIRED', 'Нужны оферта и политика.');
      const claimed = db.prepare('UPDATE portal_invites SET completed_at=? WHERE id=? AND completed_at IS NULL AND revoked_at IS NULL').run(now(), invite.id);
      if (!claimed.changes) throw gone();
      const card = db.prepare('SELECT customer_id AS customerId FROM portal_installations WHERE id=?').get(id);
      const known = db.prepare('SELECT id, name FROM portal_customers WHERE email=?').get(email);
      let previous = null;
      if (known && known.id !== card.customerId) {
        db.prepare('UPDATE portal_installations SET customer_id=? WHERE id=?').run(known.id, id);
        previous = card.customerId;
        if (!String(known.name || '').trim()) db.prepare('UPDATE portal_customers SET name=? WHERE id=?').run(name, known.id);
      } else {
        // Временная персона «Приглашение…» получает имя и почту; у настоящего клиента заполняются только пустые поля.
        db.prepare(`UPDATE portal_customers SET name=CASE WHEN trim(name)='' OR name LIKE 'Приглашение%' THEN ? ELSE name END,
          email=CASE WHEN email='' THEN ? ELSE email END WHERE id=?`).run(name, email, card.customerId);
      }
      if (telegram) db.prepare("UPDATE portal_customers SET telegram=? WHERE id=? AND telegram=''").run(telegram, known?.id || card.customerId);
      // Удаляется только пустая временная персона приглашения, настоящий клиент — никогда.
      if (previous && !db.prepare('SELECT 1 FROM portal_installations WHERE customer_id=?').get(previous)) {
        db.prepare("DELETE FROM portal_customers WHERE id=? AND email='' AND name LIKE 'Приглашение%'").run(previous);
      }
      db.prepare('INSERT INTO portal_payment_requests (name, body, actor, created_at) VALUES (?, ?, ?, ?)').run(name, [
        `Анкета по ссылке-приглашению (оплата вне сайта), тариф ${invite.tariffId}`,
        invite.note ? `Заметка: ${invite.note}` : '',
        `Почта: ${email}`,
        telegram ? `Telegram: ${telegram}` : '',
        `Установка: ${id}`,
        invite.reserveRef ? `Код брони сервера: ${invite.reserveRef.slice(0, 6)}…` : '',
        'Оферта и политика приняты.',
      ].filter(Boolean).join('\n'), 'invite', now());
      let result;
      try {
        result = await portal.confirmExternal({
          installation_id: id, tariff_id: invite.tariffId, contact: email, ...(invite.reserveRef ? { reserve_ref: invite.reserveRef } : {}),
        });
      } catch (err) {
        // Портал недоступен: анкету можно отправить ещё раз.
        db.prepare('UPDATE portal_invites SET completed_at=NULL WHERE id=?').run(invite.id);
        fail(err);
      }
      const status = result.provision?.status || 'paid';
      db.prepare('UPDATE portal_installations SET status=?, blocker=? WHERE id=?').run(status, result.provision?.error || '', id);
      journal(id, 'invite_completed', String(invite.id), 'site');
      return { installationId: id, status, blocker: result.provision?.error || '', missing: result.provision?.missing || [], tariffId: invite.tariffId };
    },

    async submitBotToken(body) {
      requirePortal();
      const id = String(body.installationId || '');
      const row = db.prepare('SELECT id FROM portal_installations WHERE id=?').get(id);
      if (!row) throw apiError(404, 'UNKNOWN_INSTALLATION', TEXT.not_found);
      let result;
      try { result = await portal.botToken({ installation_id: id, token: body.token, skip: body.skip === true }); }
      catch (err) { fail(err); }
      db.prepare('UPDATE portal_installations SET status=?, blocker=? WHERE id=?').run(
        result.status || 'awaiting_bot_token', result.error || '', id,
      );
      journal(id, body.skip === true ? 'bot_pool' : 'bot_token', '', 'site');
      return { installationId: id, status: result.status || '', blocker: result.error || '', missing: result.missing || [] };
    },
  };
  Object.assign(desk, createCustomerDesk({
    db, portal, journal, list: (opts) => desk.list(opts),
    err: (status, code, message) => apiError(status, code, message),
    now: () => now(),
  }));
  return desk;
}
