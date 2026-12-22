/** Расширение Портала обслуживания. В репозитории ClientDesk его нет.
 * Публикация передаёт абсолютный путь к этому файлу в CRM_EXTENSIONS.
 * Загрузчик: telegram-bot-crm crm/server/extensions.mjs. */

import { bindPortal, createPortalDesk } from './portal-desk.mjs';
import { migratePortal } from './portal-schema.mjs';
import { mountAgentLogin } from './portal-agent-login.mjs';

export const name = 'portal';

export async function register(app, ctx) {
  const { db, config, auth, apiError, safeEqual } = ctx;
  if (!config.portalJobsUrl) throw new Error('PORTAL_JOBS_URL нужен для расширения portal.');
  bindPortal(ctx);
  migratePortal(db);
  // Срок ссылки-приглашения до первого открытия, сутки (по умолчанию 14).
  const portalDesk = createPortalDesk({ db, config, inviteDays: Number(process.env.PORTAL_INVITE_DAYS) || undefined });
  const isAdmin = (req) => req.user?.role === 'admin';
  // Только администратор: токены, возврат денег, необратимые действия с сервером, смена клиента, возврат клиента из архива.
  const adminOnly = (req, _res, next) => (isAdmin(req) ? next() : next(apiError(403, 'FORBIDDEN', 'Доступно только администратору.')));
  // Ошибки архива несут список невыполненных условий: { error, code, blockers: [{ code, detail, message }] }.
  const withBlockers = (fn) => async (req, res, next) => {
    try { await fn(req, res); } catch (err) {
      if (Array.isArray(err.blockers) && err.status) return res.status(err.status).json({ error: err.message, code: err.code, blockers: err.blockers });
      next(err);
    }
  };
  const ADMIN_ACTIONS = new Set(['server_delete', 'data_wipe', 'server_recreate', 'server_stop', 'server_start']);
  app.get('/api/portal', auth, async (req, res) => res.json(await portalDesk.list({ archived: req.query.archived === '1' })));
  // Клиенты (покупатели) и карточка клиента. Глубокая ссылка UI: /?page=invites&tab=clients&customer=ID.
  app.get('/api/portal/chats/:id', auth, async (req, res) => {
    res.json(await portalDesk.chatCustomer(req.params.id));
  });
  app.get('/api/portal/customers', auth, async (req, res) => {
    const q = req.query || {};
    res.json(await portalDesk.listCustomers({ q: q.q || '', f: q.f || '', archived: q.archived || '', test: q.test || '' }));
  });
  app.get('/api/portal/customers/:id', auth, async (req, res) => {
    res.json(await portalDesk.getCustomer({ customerId: req.params.id, before: req.query.before }));
  });
  app.patch('/api/portal/customers/:id', auth, (req, res) => {
    res.json(portalDesk.updateCustomer({ customerId: req.params.id, patch: req.body || {}, actor: req.user.name }));
  });
  app.post('/api/portal/customers/:id/archive', auth, withBlockers(async (req, res) => {
    res.json(await portalDesk.archiveCustomer({ customerId: req.params.id, reason: req.body?.reason, serverWithClient: req.body?.serverWithClient === true, actor: req.user.name }));
  }));
  app.post('/api/portal/customers/:id/unarchive', auth, adminOnly, (req, res) => {
    res.json(portalDesk.unarchiveCustomer({ customerId: req.params.id, actor: req.user.name }));
  });
  // Одна установка. Глубокая ссылка UI: /?page=portal&installation=ID.
  app.get('/api/portal/installations/:id', auth, async (req, res) => {
    res.json(await portalDesk.getInstallation({ installationId: req.params.id, before: req.query.before }));
  });
  app.get('/api/portal/installations/:id/archive-check', auth, async (req, res) => {
    res.json(await portalDesk.archiveCheck({ installationId: req.params.id, serverWithClient: req.query.serverWithClient === '1' }));
  });
  app.post('/api/portal/installations/:id/archive', auth, withBlockers(async (req, res) => {
    res.json(await portalDesk.archiveInstallation({ installationId: req.params.id, reason: req.body?.reason, serverWithClient: req.body?.serverWithClient === true, actor: req.user.name }));
  }));
  app.post('/api/portal/installations/:id/unarchive', auth, async (req, res) => {
    res.json(await portalDesk.unarchiveInstallation({ installationId: req.params.id, actor: req.user.name }));
  });
  app.post('/api/portal/installations/:id/customer', auth, adminOnly, (req, res) => {
    res.json(portalDesk.moveInstallation({ installationId: req.params.id, customerId: req.body?.customerId, actor: req.user.name }));
  });
  app.post('/api/portal/installations/:id/attach', auth, async (req, res) => {
    res.json(await portalDesk.attachInstallation({ installationId: req.params.id, customerId: req.body?.customerId, actor: req.user.name }));
  });
  app.post('/api/portal/installations/:id/close', auth, (req, res) => {
    res.json(portalDesk.closeInstallation({ installationId: req.params.id, reason: req.body?.reason, actor: req.user.name }));
  });
  app.get('/api/portal/installations/:id/agent-auth', auth, async (req, res) => {
    res.json(await portalDesk.installationAgentAuths({ installationId: req.params.id }));
  });
  app.post('/api/portal/installations/:id/agent-auth', auth, async (req, res) => {
    res.json(await portalDesk.applyAgentAuth({
      installationId: req.params.id,
      agent: req.body?.agent,
      slotId: req.body?.slotId,
      actor: req.user.name,
    }));
  });
  app.post('/api/portal/installations/:id/server-check', auth, async (req, res) => {
    res.json(await portalDesk.checkServer({ installationId: req.params.id, actor: req.user.name }));
  });
  app.post('/api/portal/notes', auth, (req, res) => {
    res.status(201).json(portalDesk.addNote({ ...req.body, actor: req.user.name }));
  });
  app.delete('/api/portal/notes/:id', auth, (req, res) => {
    res.json(portalDesk.deleteNote({ id: req.params.id, actor: req.user.name, admin: isAdmin(req) }));
  });
  app.get('/api/portal/journal', auth, (req, res) => {
    const q = req.query || {};
    res.json(portalDesk.journalPage({ installationId: q.installation || '', customerId: Number(q.customer) || 0, before: Number(q.before) || 0, limit: Number(q.limit) || 50 }));
  });
  // Публичный ключ Портала для сервера клиента: только вошедший сотрудник (оператор или администратор).
  app.get('/api/portal/access-script', auth, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await portalDesk.accessScript(req.query.user));
  });
  app.post('/api/portal/customers', auth, (req, res) => {
    res.status(201).json(portalDesk.openCustomer({ ...req.body, actor: req.user.name }));
  });
  app.post('/api/portal/installations', auth, async (req, res) => {
    res.status(201).json(await portalDesk.openInstallation({ ...req.body, actor: req.user.name }));
  });
  app.post('/api/portal/installations/:id/tariff', auth, async (req, res) => {
    res.json(await portalDesk.startTariff({ ...req.body, installationId: req.params.id, actor: req.user.name }));
  });
  // Только тестовые данные (e2e+…@example.com, приглашения TEST …): боевые записи — 409.
  app.post('/api/portal/installations/:id/purge-test', auth, (req, res) => {
    res.json(portalDesk.purgeTestInstallation({ installationId: req.params.id, actor: req.user.name }));
  });
  app.post('/api/portal/installations/:id/external-paid', auth, async (req, res) => {
    res.json(await portalDesk.confirmExternalOrder({ ...req.body, installationId: req.params.id, actor: req.user.name }));
  });
  app.get('/api/portal/pools', auth, async (_req, res) => res.json(await portalDesk.pools()));
  app.get('/api/portal/pools/platform', auth, async (_req, res) => res.json(await portalDesk.poolPlatform()));
  app.post('/api/portal/pools/platform', auth, async (req, res) => res.json(await portalDesk.poolPlatform(req.body || {})));
  app.delete('/api/portal/pools/platform', auth, async (_req, res) => res.json(await portalDesk.poolPlatform(null)));
  app.post('/api/portal/pools/release', auth, async (req, res) => {
    res.json(await portalDesk.poolChange('release', { ...req.body, actor: req.user.name }));
  });
  app.post('/api/portal/pools/remove', auth, async (req, res) => {
    res.json(await portalDesk.poolChange('remove', { ...req.body, actor: req.user.name }));
  });
  // Вход агента на сервере Портала: до маршрутов /api/portal/auths*, оператор и администратор.
  mountAgentLogin(app, { config, auth, apiError });
  // Авторизации агентов в хранилище Портала: список с отпечатками, добавление файлов, освобождение, удаление.
  app.get('/api/portal/auths', auth, async (_req, res) => res.json(await portalDesk.auths()));
  app.post('/api/portal/auths', auth, async (req, res) => {
    res.status(201).json(await portalDesk.authAdd({ ...req.body, actor: req.user.name }));
  });
  app.post('/api/portal/auths/release', auth, async (req, res) => {
    res.json(await portalDesk.authChange('release', { ...req.body, actor: req.user.name }));
  });
  app.post('/api/portal/auths/remove', auth, async (req, res) => {
    res.json(await portalDesk.authChange('remove', { ...req.body, actor: req.user.name }));
  });
  // Токены Портала — только администратор CRM.
  app.get('/api/portal/tokens', auth, adminOnly, async (_req, res) => res.json(await portalDesk.tokens()));
  app.post('/api/portal/tokens', auth, adminOnly, async (req, res) => {
    res.status(201).json(await portalDesk.tokenIssue({ ...req.body, actor: req.user.name }));
  });
  app.post('/api/portal/tokens/:id/revoke', auth, adminOnly, async (req, res) => {
    res.json(await portalDesk.tokenRevoke({ tokenId: req.params.id, actor: req.user.name }));
  });
  // Бронь сервера пула под ссылку клиента (замена bin/ref-link.mjs для экрана CRM).
  app.post('/api/portal/refs', auth, async (req, res) => {
    res.status(201).json(await portalDesk.reserveServer({ ...req.body, actor: req.user.name }));
  });
  app.post('/api/portal/refs/drop', auth, async (req, res) => {
    res.json(await portalDesk.dropReserve({ ...req.body, actor: req.user.name }));
  });
  app.get('/api/portal/pools/:kind', auth, async (req, res) => res.json(await portalDesk.poolList(req.params.kind)));
  app.post('/api/portal/pools/:kind', auth, async (req, res) => {
    res.status(201).json(await portalDesk.poolAdd(req.params.kind, { ...req.body, actor: req.user.name }));
  });
  app.post('/api/portal/servers', auth, async (req, res) => {
    res.status(201).json(await portalDesk.openServer({ ...req.body, actor: req.user.name }));
  });
  app.post('/api/portal/payment-requests', auth, (req, res) => {
    res.status(201).json(portalDesk.askOtherPayment({ ...req.body, actor: req.user.name }));
  });
  app.post('/api/portal/installations/:id/payment', auth, async (req, res) => {
    res.json(await portalDesk.payment({ ...req.body, installationId: req.params.id, actor: req.user.name }));
  });
  app.post('/api/portal/installations/:id/payment-sync', auth, async (req, res) => {
    res.json(await portalDesk.syncPayment({ installationId: req.params.id, actor: req.user.name }));
  });
  app.post('/api/portal/installations/:id/refund', auth, adminOnly, async (req, res) => {
    res.json(await portalDesk.refundPayment({ ...req.body, installationId: req.params.id, actor: req.user.name }));
  });
  app.post('/api/portal/installations/:id/unbind', auth, async (req, res) => {
    res.json(await portalDesk.unbindCard({ installationId: req.params.id, actor: req.user.name }));
  });
  app.post('/api/portal/installations/update-all', auth, async (req, res) => {
    res.json(await portalDesk.updateAllBots({ actor: req.user.name }));
  });
  app.post('/api/portal/installations/:id/actions', auth, async (req, res, next) => {
    if (ADMIN_ACTIONS.has(String(req.body?.type || '')) && !isAdmin(req)) return next(apiError(403, 'FORBIDDEN', 'Удалить, стереть или пересоздать сервер может только администратор.'));
    res.json(await portalDesk.act({ ...req.body, installationId: req.params.id, actor: req.user.name }));
  });
  // Приём с сайта: Bearer SITE_INTAKE_TOKEN и предел запросов на адрес.
  // Неверный токен — не больше 20 попыток за 15 минут, всего — 300 запросов в минуту.
  const intakeRate = new Map();
  function intakeHit(key, cap, windowMs) {
    const at = Date.now();
    const rate = intakeRate.get(key) || { count: 0, until: at + windowMs };
    if (rate.until < at) { rate.count = 0; rate.until = at + windowMs; }
    rate.count += 1;
    intakeRate.set(key, rate);
    if (intakeRate.size > 10000) intakeRate.delete(intakeRate.keys().next().value);
    return rate.count > cap;
  }
  function siteIntake(req, res, next) {
    if (!config.siteIntakeToken) return next(apiError(503, 'SITE_INTAKE_OFF', 'Приём заявок с сайта не включён.'));
    const ip = req.ip || 'unknown';
    const bad = intakeRate.get('bad:' + ip);
    if (bad && bad.count >= 20 && bad.until > Date.now()) {
      res.set('Retry-After', '900');
      return next(apiError(429, 'SITE_RATE_LIMIT', 'Слишком много запросов.'));
    }
    if (intakeHit('all:' + ip, 300, 60000)) return next(apiError(429, 'SITE_RATE_LIMIT', 'Слишком много запросов.'));
    const bearer = (req.get('authorization') || '').replace(/^Bearer /, '');
    if (!safeEqual(bearer, config.siteIntakeToken)) {
      intakeHit('bad:' + ip, 20, 15 * 60000);
      return next(apiError(401, 'UNAUTHORIZED', 'Заявка не принята.'));
    }
    next();
  }
  app.post('/api/portal/invites', auth, (req, res) => {
    res.status(201).json(portalDesk.createInvite({ ...req.body, actor: req.user.name }));
  });
  app.get('/api/portal/invites', auth, (_req, res) => res.json({ invites: portalDesk.listInvites() }));
  app.post('/api/portal/invites/:id/revoke', auth, (req, res) => {
    res.json(portalDesk.revokeInvite({ id: req.params.id, actor: req.user.name }));
  });
  app.post('/api/site/invites/open', siteIntake, (req, res) => {
    res.json(portalDesk.openInvite({ token: req.body?.token }));
  });
  app.post('/api/site/orders/:id/contact', siteIntake, async (req, res) => {
    res.json(await portalDesk.submitInviteContact({ ...req.body, installationId: req.params.id }));
  });
  app.post('/api/site/external-orders', siteIntake, async (req, res) => {
    res.status(201).json(await portalDesk.openSiteOrder({...req.body, kind:'payment', subscriptionAccepted:false}, true));
  });
  app.post('/api/site/orders', siteIntake, async (req, res) => {
    res.status(201).json(await portalDesk.openSiteOrder(req.body || {}));
  });
  app.post('/api/site/orders/:id/sync', siteIntake, async (req, res) => {
    res.json(await portalDesk.syncSiteOrder({ installationId: req.params.id }));
  });
  app.post('/api/site/orders/:id/host-token', siteIntake, async (req, res) => {
    res.json(await portalDesk.submitHostToken({ installationId: req.params.id, token: req.body?.token }));
  });
  app.post('/api/site/orders/:id/host-offer', siteIntake, async (req, res) => {
    res.json(await portalDesk.hostOffer({ installationId: req.params.id }));
  });
  app.post('/api/site/orders/:id/host-address', siteIntake, async (req, res) => {
    res.json(await portalDesk.submitHostAddress({ installationId: req.params.id, host: req.body?.host, sshUser: req.body?.sshUser }));
  });
  app.post('/api/site/orders/:id/bot-token', siteIntake, async (req, res) => {
    res.json(await portalDesk.submitBotToken({ installationId: req.params.id, token: req.body?.token, skip: req.body?.skip === true }));
  });
}
