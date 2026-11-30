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
import { createMaxSupport } from '../src/bot/max-support.mjs';
import { ensureDir } from '../src/util.mjs';
import { createJobService } from '../src/jobs/service.mjs';
import { collectDue } from '../src/jobs/clock.mjs';
import { createChargeState } from '../src/payments/charge.mjs';
import { createPaymentLedger } from '../src/payments/ledger.mjs';
import { collectRenewals } from '../src/payments/renew.mjs';
import { createTbank } from '../src/payments/tbank.mjs';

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
const worker = createSshWorker({ config, auth, releases, intents, clients, secretBox, jobs });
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
const dueTimer = setInterval(() => { collectDue(jobs, config.dataDir).catch(() => {}); }, 15 * 60 * 1000);
dueTimer.unref();
collectDue(jobs, config.dataDir).catch(() => {});
const renewTimer = setInterval(() => {
  collectRenewals({
    jobs,
    bank: createTbank(config.tbank || {}),
    ledger: createPaymentLedger(config.dataDir),
    charges: createChargeState(config.dataDir),
  }).catch(() => {});
}, 15 * 60 * 1000);
renewTimer.unref();
collectRenewals({
  jobs,
  bank: createTbank(config.tbank || {}),
  ledger: createPaymentLedger(config.dataDir),
  charges: createChargeState(config.dataDir),
}).catch(() => {});
const ctx = { config, auth, releases, intents, worker, clients, secretBox, portal, access, tickets, backups, ops, jobs };
const botApp = createInstallerBot(ctx);
if (botApp) ctx.botHandleUpdate = botApp.handleUpdate;
const supportBot = createSupportBot(ctx);
const maxSupport = createMaxSupport(ctx);
if (supportBot) ctx.supportHandleUpdate = supportBot.handleUpdate;
if (tickets && (supportBot || maxSupport)) {
  setInterval(() => {
    tickets.deliverNext(async (row) => {
      if (row.channel === 'max') {
        if (!maxSupport) throw Object.assign(new Error('max_off'), { code: 'max_off' });
        return maxSupport.send(row);
      }
      if (!supportBot) throw Object.assign(new Error('support_off'), { code: 'support_off' });
      return supportBot.send(row);
    }).catch(() => {});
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
if (maxSupport) starts.push(maxSupport.start());
if (starts.length) await Promise.all(starts);
