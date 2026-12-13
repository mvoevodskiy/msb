/** Расширение Портала обслуживания. В репозитории ClientDesk его нет.
 * Публикация передаёт абсолютный путь к этому файлу в CRM_EXTENSIONS.
 * Загрузчик: telegram-bot-crm crm/server/extensions.mjs. */

import { bindPortal, createPortalDesk } from './portal-desk.mjs';
import { migratePortal } from './portal-schema.mjs';

export const name = 'portal';

export async function register(app, ctx) {
  const { db, config, auth, apiError, safeEqual } = ctx;
  if (!config.portalJobsUrl) throw new Error('PORTAL_JOBS_URL нужен для расширения portal.');
  bindPortal(ctx);
  migratePortal(db);
  const portalDesk = createPortalDesk({ db, config });
  app.get('/api/portal', auth, async (_req, res) => res.json(await portalDesk.list()));
  app.get('/api/portal/access-script', auth, async (req, res) => {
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
  app.post('/api/portal/installations/:id/refund', auth, async (req, res) => {
    res.json(await portalDesk.refundPayment({ ...req.body, installationId: req.params.id, actor: req.user.name }));
  });
  app.post('/api/portal/installations/:id/unbind', auth, async (req, res) => {
    res.json(await portalDesk.unbindCard({ installationId: req.params.id, actor: req.user.name }));
  });
  app.post('/api/portal/installations/:id/actions', auth, async (req, res) => {
    res.json(await portalDesk.act({ ...req.body, installationId: req.params.id, actor: req.user.name }));
  });
  function siteIntake(req, _res, next) {
    if (!config.siteIntakeToken) return next(apiError(503, 'SITE_INTAKE_OFF', 'Приём заявок с сайта не включён.'));
    const bearer = (req.get('authorization') || '').replace(/^Bearer /, '');
    if (!safeEqual(bearer, config.siteIntakeToken)) return next(apiError(401, 'UNAUTHORIZED', 'Заявка не принята.'));
    next();
  }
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
