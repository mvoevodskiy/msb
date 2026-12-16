#!/usr/bin/env node
import { loadConfig } from '../src/config.mjs';
import { createAuthStore } from '../src/store/auth.mjs';
import { createReleaseStore } from '../src/store/releases.mjs';
import { createIntentStore } from '../src/store/intents.mjs';
import { createClientStore } from '../src/store/clients.mjs';
import { createSecretBox } from '../src/store/secrets.mjs';
import { createSshWorker } from '../src/ssh/worker.mjs';
import { createServer } from '../src/api/server.mjs';
import { createInstallerBot } from '../src/bot/app.mjs';
import { createAccess } from '../src/portal/access.mjs';
import { openPortal } from '../src/portal/db.mjs';
import { createDirectorySync } from '../src/portal/directory.mjs';
import { createSqlStore } from '../src/portal/sql-store.mjs';
import { createTicketService } from '../src/portal/ticket-service.mjs';
import { createBackupService } from '../src/portal/backups.mjs';
import { createInstallationOps } from '../src/portal/installation-ops.mjs';
import { createSupportBot } from '../src/bot/support.mjs';
import { ensureDir } from '../src/util.mjs';
import { createJobService } from '../src/jobs/service.mjs';
import { createGrants } from '../src/jobs/grants.mjs';
import { createContacts } from '../src/notify/contacts.mjs';
import { testInstallationCheck } from '../src/ssh/telegram-gate.mjs';
import { createBus } from '../src/notify/bus.mjs';
import { createTelegramTransport } from '../src/notify/telegram.mjs';
import { createEmailTransport } from '../src/notify/email.mjs';
import { deliverDue, deliverRenewals } from '../src/notify/deliver.mjs';
import { createChargeState } from '../src/payments/charge.mjs';
import { createPaymentLedger } from '../src/payments/ledger.mjs';
import { collectRenewals } from '../src/payments/renew.mjs';
import { createNetangelsPower, runExpiry } from '../src/jobs/expiry.mjs';
import { settleReady } from '../src/payments/access.mjs';
import { noteSystemReady, resumePaidInstall, retryWaiting } from '../src/payments/provision.mjs';
import { createTbank } from '../src/payments/tbank.mjs';
import { createPoolStore } from '../src/pools/inventory.mjs';
import { createAgentAuthStore } from '../src/pools/agent-auth.mjs';
import { createLoginSessions } from '../src/pools/login-sessions.mjs';
import { createOwnerAlert } from '../src/notify/owner.mjs';
import { createInstallSecrets } from '../src/store/install-secrets.mjs';

const config = loadConfig();
await ensureDir(config.dataDir);

const portal = await openPortal(config.databaseUrl);
const directory = createDirectorySync(portal);
const auth = createAuthStore(config.dataDir);
const releases = createReleaseStore(config.dataDir);
const intents = createIntentStore(config.dataDir);
const clients = createClientStore(config.dataDir, {
  onWrite: (kind, rec) => directory.save(kind, rec),
});
const secretBox = createSecretBox();
await auth.init();
await releases.init();
await intents.init();
await clients.init();
await directory.backfill(clients);

const jobs = createJobService(config.dataDir);
const grants = createGrants(config.dataDir);
const pools = createPoolStore(config.dataDir, { envPlatform: config.poolPlatform });
const agentAuth = createAgentAuthStore(config.dataDir);
// Вход агентов на сервере из CRM: сессии входа под pty во временном HOME (/run/msb-login).
const loginSessions = createLoginSessions({
  store: agentAuth,
  dataDir: config.dataDir,
  deliver: (installationId, slots) => worker.deliverAgentAuth(installationId, slots),
});
await loginSessions.sweep().catch(() => 0);
const alertOwner = createOwnerAlert({
  token: process.env.TG_CRM_BOT || '', chatId: config.ownerAlert.chatId, threadId: config.ownerAlert.threadId,
});
const installSecrets = createInstallSecrets(config.dataDir);
const charges = createChargeState(config.dataDir);
const ledger = createPaymentLedger(config.dataDir);
const contacts = createContacts(config.dataDir);
const bank = createTbank(config.tbank || {});
const bus = createBus({
  dataDir: config.dataDir,
  transports: [
    createTelegramTransport({ token: process.env.TG_CRM_BOT || '', contacts }),
    createEmailTransport({
      smtpUrl: process.env.SMTP_URL || '',
      from: process.env.SMTP_FROM || '',
      contacts,
    }),
  ],
});
function paymentCtx() {
  return {
    jobs, grants, charges, ledger, bank, clients, config, pools, secrets: installSecrets, intents, contacts,
    bus, siteHost: config.siteHost, agentAuth, alertOwner,
    deliverModel: (installationId) => worker.deliverModel(installationId),
    deliverAgentAuth: (installationId, slots) => worker.deliverAgentAuth(installationId, slots),
    pullAgentAuth: (installationId, options) => worker.pullAgentAuth(installationId, options),
  };
}
const worker = createSshWorker({
  config, auth, releases, intents, clients, secretBox, jobs,
  isTestInstallation: testInstallationCheck(contacts),
  onBotReady: async (installationId) => {
    const rec = await clients.getInstallation(installationId);
    if (rec?.origin === 'site') {
      await resumePaidInstall({ ...paymentCtx(), installationId, at: new Date() });
      return;
    }
    await settleReady({ ...paymentCtx(), installationId, at: new Date() });
  },
  onSystemReady: (installationId) => noteSystemReady({
    ...paymentCtx(), secretBox, installationId,
  }),
  poolPlatform: () => pools.platformSecret(),
  agentAuth,
});
// Возврат денег идёт через applyBankStatus с узким контекстом: снятие авторизаций берётся из пула.
pools.pullAgentAuth = (installationId, options) => worker.pullAgentAuth(installationId, options);
await worker.start();
const access = createAccess({
  policy: config.accessPolicy,
  findGrant: (installationId, capability) => portal.findGrant(installationId, capability),
});
const tickets = portal.enabled ? createTicketService(createSqlStore(portal)) : null;
const backups = tickets ? createBackupService(tickets.store) : null;

const ops = createInstallationOps({
  run: (installation, options) => worker.runAdmin(installation, options),
});
const dueTimer = setInterval(() => {
  deliverDue({ jobs, charges, bus, dataDir: config.dataDir, clients }).catch(() => {});
}, 15 * 60 * 1000);
dueTimer.unref();
deliverDue({ jobs, charges, bus, dataDir: config.dataDir, clients }).catch(() => {});
const renewTimer = setInterval(() => {
  collectRenewals({ jobs, bank, ledger, charges, clients })
    .then((rows) => deliverRenewals(rows, bus))
    .catch(() => {});
}, 15 * 60 * 1000);
renewTimer.unref();
collectRenewals({ jobs, bank, ledger, charges, clients })
  .then((rows) => deliverRenewals(rows, bus))
  .catch(() => {});
// Просрочка оплаты (В5): «Срок истёк», через 48 ч выключение нашего сервера, включение после оплаты.
const serverPower = createNetangelsPower({ poolPlatform: () => pools.platformSecret() });
const expiryPass = () => runExpiry({ jobs, clients, power: serverPower, alertOwner, crmUrl: process.env.CRM_PUBLIC_URL || undefined }).catch(() => {});
const expiryTimer = setInterval(expiryPass, 15 * 60 * 1000);
expiryTimer.unref();
expiryPass();
// Заказы no_server, no_model и no_bot подхватываются сами, без sync из браузера клиента.
const waitingTimer = setInterval(() => {
  retryWaiting({ ...paymentCtx(), at: new Date() }).catch(() => {});
}, 5 * 60 * 1000);
waitingTimer.unref();
const ctx = {
  config, auth, releases, intents, worker, clients, secretBox, portal, access, tickets, backups, ops,
  jobs, grants, charges, ledger, contacts, pools, secrets: installSecrets,
  bus, siteHost: config.siteHost, agentAuth, loginSessions, alertOwner,
  deliverModel: (installationId) => worker.deliverModel(installationId),
  deliverAgentAuth: (installationId, slots) => worker.deliverAgentAuth(installationId, slots),
  pullAgentAuth: (installationId, options) => worker.pullAgentAuth(installationId, options),
  publicKey: () => worker.getPublicKey(),
};
const botApp = createInstallerBot(ctx);
if (botApp) ctx.botHandleUpdate = botApp.handleUpdate;
const supportBot = createSupportBot(ctx);
if (supportBot) ctx.supportHandleUpdate = supportBot.handleUpdate;
if (tickets && supportBot) {
  setInterval(() => {
    tickets.deliverNext((row) => supportBot.send(row)).catch(() => {});
  }, 1000);
}

const server = createServer(ctx);
server.listen(config.port, '0.0.0.0', () => {
  console.log(`[msb-updates] http://0.0.0.0:${config.port} data=${config.dataDir}`);
  console.log(`[portal] policy=${config.accessPolicy} db=${portal.enabled ? 'on' : 'off'} updates=${config.updatesBaseUrl ? 'set' : 'unset'}`);
  console.log(`[msb-updates] public key:\n${worker.getPublicKey()}`);
});

const starts = [];
if (botApp) starts.push(botApp.start());
if (supportBot) starts.push(supportBot.start());
if (config.crmBotToken && config.botMode === 'webhook') {
  const crmUrl = `${config.baseUrl}/telegram/crm`;
  const body = { url: crmUrl, allowed_updates: ['message'] };
  if (config.crmWebhookSecret) body.secret_token = config.crmWebhookSecret;
  starts.push(fetch(`https://api.telegram.org/bot${config.crmBotToken}/setWebhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).then((response) => {
    console.log(`[crm-bot] webhook → ${crmUrl} ${response.ok ? 'ok' : 'failed'}`);
  }).catch(() => {
    console.log(`[crm-bot] webhook → ${crmUrl} failed`);
  }));
}
if (starts.length) await Promise.all(starts);
