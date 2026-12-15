import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJsonBody, sendJson } from '../util.mjs';
import { buildAccessScript } from '../bot/access-script.mjs';
import { isTelegramBotToken } from '../store/clients.mjs';
import { normalizeBackupReport, publicBackup } from '../portal/backups.mjs';
import { handleJobs } from '../jobs/http.mjs';
import { handleInstaller } from '../installer/http.mjs';
import { handlePayments } from '../payments/http.mjs';
import { handlePools } from '../pools/http.mjs';
import { handleAdminTokens } from './admin-tokens.mjs';
import { handleOwnerAlert } from './owner-alert-http.mjs';
import { serviceActor } from '../jobs/http.mjs';
import { purgeTestInstallation } from '../e2e/purge.mjs';
import { acceptCrmUpdate } from '../notify/bind.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, '../../web/public');

export function createServer(ctx) {
  const { config, auth, releases, intents, worker, clients, secretBox } = ctx;

  async function authenticate(req) {
    const h = req.headers.authorization || '';
    const m = /^Bearer\s+(.+)$/i.exec(h);
    if (!m) return null;
    return auth.resolveBearer(m[1].trim());
  }

  function requireScope(meta, scope) {
    if (!meta || !auth.hasScope(meta, scope)) {
      const err = new Error('forbidden');
      err.status = 403;
      throw err;
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const { pathname } = url;

      if (req.method === 'GET' && pathname === '/healthz') {
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'GET' && (pathname === '/offer' || pathname === '/privacy')) {
        return serveStatic(res, pathname === '/offer' ? '/offer.html' : '/privacy.html');
      }

      // static web
      if (req.method === 'GET' && (pathname === '/' || pathname.startsWith('/web/') || pathname === '/app.js' || pathname === '/app.css')) {
        return serveStatic(res, pathname === '/' ? '/index.html' : pathname.replace(/^\/web/, '') || '/index.html');
      }

      // telegram webhook
      if (req.method === 'POST' && pathname === '/telegram/webhook') {
        if (config.webhookSecret) {
          const got = req.headers['x-telegram-bot-api-secret-token'];
          if (got !== config.webhookSecret) return sendJson(res, 401, { error: 'bad webhook secret' });
        }
        const body = await readJsonBody(req);
        if (ctx.botHandleUpdate) await ctx.botHandleUpdate(body);
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/telegram/crm') {
        if (config.crmWebhookSecret) {
          const got = req.headers['x-telegram-bot-api-secret-token'];
          if (got !== config.crmWebhookSecret) return sendJson(res, 401, { error: 'bad webhook secret' });
        }
        const body = await readJsonBody(req);
        if (ctx.contacts) await acceptCrmUpdate({ token: config.crmBotToken, contacts: ctx.contacts, update: body });
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/telegram/support') {
        if (config.supportWebhookSecret) {
          const got = req.headers['x-telegram-bot-api-secret-token'];
          if (got !== config.supportWebhookSecret) return sendJson(res, 401, { error: 'bad webhook secret' });
        }
        const body = await readJsonBody(req);
        if (ctx.supportHandleUpdate) await ctx.supportHandleUpdate(body);
        return sendJson(res, 200, { ok: true });
      }

      if (pathname.startsWith('/v1/')) {
        return await handleApi(req, res, url);
      }

      sendJson(res, 404, { error: 'not found' });
    } catch (err) {
      const status = err.status || (err.code === 'BODY_TOO_LARGE' ? 413 : 500);
      sendJson(res, status, { error: err.message || String(err) });
    }
  });

  async function handleApi(req, res, url) {
    const { pathname } = url;
    const meta = await authenticate(req);
    if (await handleJobs(req, res, url, { ...ctx, meta })) return;
    if (await handleInstaller(req, res, url, {
      ...ctx,
      accessScript: (username) => buildAccessScript({ publicKey: worker.getPublicKey(), username }),
    })) return;
    if (await handlePools(req, res, url, ctx)) return;
    if (await handleAdminTokens(req, res, url, ctx)) return;
    if (await handleOwnerAlert(req, res, url, ctx)) return;
    // Удаление тестовых данных e2e (почта e2e+…@example.com): только с сервисным токеном.
    if (req.method === 'POST' && pathname === '/v1/e2e/purge') {
      if (!serviceActor(ctx, req)) return sendJson(res, 401, { error: 'unauthorized' });
      try {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await purgeTestInstallation(ctx, body.installation_id));
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.code || 'bad_request' });
      }
    }
    if (await handlePayments(req, res, url, ctx)) return;

    if (req.method === 'GET' && pathname === '/v1/installer/info') {
      if (!meta) return sendJson(res, 401, { error: 'unauthorized' });
      return sendJson(res, 200, {
        public_key: worker.getPublicKey(),
        egress_ips: config.egressIps,
        instruction: 'Новая установка MSB: создать сервер, настроить уже существующую систему или перенести данные IIA.',
        base_url: config.baseUrl,
      });
    }

    if (req.method === 'GET' && pathname === '/v1/installer/access-script') {
      if (!meta) return sendJson(res, 401, { error: 'unauthorized' });
      const username = sshUsername(url.searchParams.get('user') || 'root');
      if (!username) return sendJson(res, 400, { error: 'bad_user' });
      return sendJson(res, 200, {
        username,
        script: buildAccessScript({ publicKey: worker.getPublicKey(), username }),
      });
    }

    if (req.method === 'GET' && pathname === '/v1/me') {
      if (!meta) return sendJson(res, 401, { error: 'unauthorized' });
      const user = await auth.ensureUser(meta.tg_user_id);
      return sendJson(res, 200, {
        tg_user_id: meta.tg_user_id,
        kind: meta.kind,
        scopes: meta.scopes,
        boxes: user.boxes || [],
      });
    }

    if (req.method === 'POST' && pathname === '/v1/auth/web-links') {
      if (!meta) return sendJson(res, 401, { error: 'unauthorized' });
      requireScope(meta, 'web:open');
      const body = await readJsonBody(req);
      const link = await auth.createWebLink({
        tgUserId: body.tg_user_id || meta.tg_user_id,
        ttlSec: body.ttl_sec || 900,
      });
      return sendJson(res, 200, {
        link_id: link.link_id,
        expires_at: link.expires_at,
        url: `${config.baseUrl}/?t=${encodeURIComponent(link.token)}`,
      });
    }

    if (req.method === 'POST' && pathname === '/v1/auth/web-redeem') {
      const body = await readJsonBody(req);
      const issued = await auth.redeemWebLink(body.token || url.searchParams.get('t'));
      if (!issued) return sendJson(res, 401, { error: 'invalid or used link' });
      return sendJson(res, 200, {
        token: issued.token,
        expires_at: issued.meta.expires_at,
        tg_user_id: issued.meta.tg_user_id,
      });
    }

    if (req.method === 'GET' && pathname === '/v1/channels/ext/compatible') {
      if (!meta) return sendJson(res, 401, { error: 'unauthorized' });
      requireScope(meta, 'ext:read');
      const core = url.searchParams.get('core');
      const m = await releases.compatibleExt(core);
      return sendJson(res, 200, { release: m });
    }

    const chMatch = pathname.match(/^\/v1\/channels\/(core|ext)\/(latest|releases)(?:\/([^/]+))?$/);
    if (chMatch && req.method === 'GET') {
      if (!meta) return sendJson(res, 401, { error: 'unauthorized' });
      const channel = chMatch[1];
      requireScope(meta, `${channel}:read`);
      if (chMatch[2] === 'latest') {
        return sendJson(res, 200, { release: await releases.latest(channel) });
      }
      if (chMatch[3]) {
        return sendJson(res, 200, { release: await releases.getRelease(channel, chMatch[3]) });
      }
      return sendJson(res, 200, {
        index: await releases.getIndex(channel),
        releases: await releases.listManifests(channel),
      });
    }

    const assetMatch = pathname.match(/^\/v1\/assets\/([a-f0-9]{64})$/);
    if (assetMatch && req.method === 'GET') {
      if (!meta) return sendJson(res, 401, { error: 'unauthorized' });
      if (!auth.hasScope(meta, 'core:read') && !auth.hasScope(meta, 'ext:read')) {
        return sendJson(res, 403, { error: 'forbidden' });
      }
      const file = releases.openBlob(assetMatch[1]);
      if (!file) return sendJson(res, 404, { error: 'not found' });
      const st = await fsp.stat(file);
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': st.size,
      });
      fs.createReadStream(file).pipe(res);
      return;
    }

    if (req.method === 'POST' && pathname === '/v1/install/intents') {
      if (!meta) return sendJson(res, 401, { error: 'unauthorized' });
      const body = await readJsonBody(req);
      const type = body.type;
      if (type === 'ext_overlay' || type === 'empty_bot') {
        return sendJson(res, 410, { error: 'overlay_retired' });
      }
      return sendJson(res, 400, { error: 'bad type' });
    }

    if (req.method === 'POST' && pathname === '/v1/install/hoster') {
      if (!meta) return sendJson(res, 401, { error: 'unauthorized' });
      if (!clients || !secretBox) return sendJson(res, 503, { error: 'installer_unavailable' });
      const body = await readJsonBody(req);
      const botToken = String(body.bot_token || '').trim();
      if (!isTelegramBotToken(botToken)) return sendJson(res, 400, { error: 'bad_bot_token' });
      let account;
      try {
        const client = await clients.upsertFromTelegram({ id: meta.tg_user_id });
        const provider = body.provider === 'netangels' || body.provider === 'hetzner'
          ? body.provider
          : config.hoster.provider;
        account = await clients.savePlatformToken(client.tg_user_id, {
          provider,
          token: body.platform_token,
        });
        const installation = await clients.createInstallation({
          owner_tg_user_id: client.tg_user_id,
          owner_username: client.username,
          owner_name: client.name,
          origin: 'hoster',
          provider,
          platform_account_id: account.id,
          ssh_user: 'root',
          status: 'creating',
        });
        secretBox.put(installation.id, botToken);
        const intent = await intents.create({
          type: 'system_setup',
          tg_user_id: meta.tg_user_id,
          ssh_user: 'root',
          installation_id: installation.id,
          platform_account_id: account.id,
        });
        if (worker?.enqueue) await worker.enqueue(intent.id);
        return sendJson(res, 200, {
          installation: publicInstallation(installation),
          intent: publicIntent(intent),
        });
      } catch (err) {
        if (err.code === 'bot_token_refused' || err.code === 'bad_platform_token') {
          return sendJson(res, 400, { error: err.code });
        }
        throw err;
      }
    }

    if (req.method === 'POST' && pathname === '/v1/install/setup') {
      if (!meta) return sendJson(res, 401, { error: 'unauthorized' });
      if (!clients) return sendJson(res, 503, { error: 'installer_unavailable' });
      const body = await readJsonBody(req);
      const username = sshUsername(body.ssh_user || 'root');
      if (!username) return sendJson(res, 400, { error: 'bad_user' });
      const parsed = splitHost(body.host);
      if (!parsed) return sendJson(res, 400, { error: 'bad_host' });
      const port = Number(body.port) || parsed.port;
      const migrate = body.migrate_from === 'iia';
      const client = await clients.upsertFromTelegram({ id: meta.tg_user_id });
      let ownerId = client.tg_user_id;
      let botToken = '';
      if (!migrate) {
        if (!secretBox) return sendJson(res, 503, { error: 'installer_unavailable' });
        ownerId = Number(String(body.owner_tg_user_id || '').trim());
        if (!Number.isSafeInteger(ownerId) || ownerId <= 0) return sendJson(res, 400, { error: 'bad_owner' });
        botToken = String(body.bot_token || '').trim();
        if (!isTelegramBotToken(botToken)) return sendJson(res, 400, { error: 'bad_bot_token' });
      }
      const installation = await clients.createInstallation({
        owner_tg_user_id: ownerId,
        owner_username: migrate ? client.username : null,
        owner_name: migrate ? client.name : null,
        origin: migrate ? 'iia_migration' : 'setup',
        host: parsed.host,
        port,
        ssh_user: username,
        status: 'creating',
      });
      if (botToken) secretBox.put(installation.id, botToken);
      const intent = await intents.create({
        type: 'system_setup',
        tg_user_id: meta.tg_user_id,
        host: parsed.host,
        port,
        ssh_user: username,
        installation_id: installation.id,
        migrate_from: migrate ? 'iia' : null,
      });
      if (worker?.enqueue) await worker.enqueue(intent.id);
      return sendJson(res, 200, {
        installation: publicInstallation(installation),
        intent: publicIntent(intent),
      });
    }

    const intentMatch = pathname.match(/^\/v1\/install\/intents\/([^/]+)(?:\/(retry|skip-backup))?$/);
    if (intentMatch) {
      if (!meta) return sendJson(res, 401, { error: 'unauthorized' });
      const rec = await intents.get(intentMatch[1]);
      if (!rec) return sendJson(res, 404, { error: 'not found' });
      if (rec.tg_user_id !== meta.tg_user_id && meta.kind !== 'admin_publish') {
        return sendJson(res, 403, { error: 'forbidden' });
      }
      if (req.method === 'GET' && !intentMatch[2]) {
        return sendJson(res, 200, { intent: publicIntent(rec) });
      }
      if (req.method === 'POST' && intentMatch[2] === 'retry') {
        const body = await readJsonBody(req);
        if (body.host) rec.host = body.host;
        if (body.port) rec.port = body.port;
        if (body.ssh_user) rec.ssh_user = body.ssh_user;
        rec.error = null;
        await intents.save(rec);
        await worker.enqueue(rec.id);
        return sendJson(res, 200, { intent: publicIntent(await intents.get(rec.id)) });
      }
      if (req.method === 'POST' && intentMatch[2] === 'skip-backup') {
        if (rec.migrate_from !== 'iia' || rec.status !== 'awaiting_backup_confirm') {
          return sendJson(res, 409, { error: 'backup_confirm_closed' });
        }
        rec.skip_iia_backup = true;
        rec.error = null;
        await intents.save(rec);
        if (worker?.enqueue) await worker.enqueue(rec.id);
        return sendJson(res, 200, { intent: publicIntent(await intents.get(rec.id)) });
      }
    }

    if (req.method === 'GET' && pathname === '/v1/install/intents') {
      if (!meta) return sendJson(res, 401, { error: 'unauthorized' });
      const list = await intents.listByUser(meta.tg_user_id);
      return sendJson(res, 200, { intents: list.map(publicIntent) });
    }

    const backupMatch = pathname.match(/^\/v1\/installations\/([^/]+)\/backup-report$/);
    if (backupMatch && req.method === 'POST') {
      if (!meta) return sendJson(res, 401, { error: 'unauthorized' });
      requireScope(meta, 'backup:report');
      if (!ctx.backups) return sendJson(res, 503, { error: 'portal_unavailable' });
      const installation = await ctx.clients.getInstallation(decodeURIComponent(backupMatch[1]));
      if (!installation) return sendJson(res, 404, { error: 'not found' });
      if (Number(installation.owner_tg_user_id) !== Number(meta.tg_user_id)) {
        return sendJson(res, 403, { error: 'forbidden' });
      }
      const decision = await ctx.access.allow(installation, 'backup');
      if (!decision.allowed) return sendJson(res, 403, { error: 'capability_denied' });
      const report = normalizeBackupReport(await readJsonBody(req));
      const saved = await ctx.backups.report({ installation, ...report });
      return sendJson(res, 200, { backup: publicBackup(saved) });
    }

    sendJson(res, 404, { error: 'not found' });
  }

  function publicInstallation(rec) {
    return {
      id: rec.id,
      status: rec.status,
      origin: rec.origin,
      host: rec.host,
      port: rec.port,
      ssh_user: rec.ssh_user,
      error: rec.error,
    };
  }

  function sshUsername(raw) {
    const text = String(raw || '').trim();
    const lowered = text.toLowerCase();
    const username = text === '' || text === '-' || lowered === 'root' || lowered === 'по умолчанию' ? 'root' : text;
    if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(username)) return null;
    return username;
  }

  function splitHost(raw) {
    let host = String(raw || '').trim();
    let port = 22;
    if (host.includes(':') && !host.includes('://')) {
      const [name, portText] = host.split(':');
      host = name;
      port = Number(portText) || 22;
    }
    if (!host || /\s/.test(host)) return null;
    return { host, port };
  }

  function publicIntent(rec) {
    if (!rec) return null;
    return {
      id: rec.id,
      type: rec.type,
      status: rec.status,
      host: rec.host,
      port: rec.port,
      ssh_user: rec.ssh_user,
      created_at: rec.created_at,
      updated_at: rec.updated_at,
      error: rec.error,
      installation_id: rec.installation_id,
      migrate_from: rec.migrate_from,
      core_version: rec.core_version,
      ext_version: rec.ext_version,
      box_id: rec.box_id,
      log: (rec.log || []).slice(-30),
      result: rec.result && {
        finished_at: rec.result.finished_at,
        dropin: rec.result.dropin,
      },
    };
  }

  async function serveStatic(res, pathname) {
    const safe = path.normalize(pathname).replace(/^(\.\.[/\\])+/, '');
    const file = path.join(WEB_ROOT, safe);
    if (!file.startsWith(WEB_ROOT)) return sendJson(res, 403, { error: 'forbidden' });
    try {
      const data = await fsp.readFile(file);
      const ext = path.extname(file);
      const types = {
        '.html': 'text/html; charset=utf-8',
        '.js': 'application/javascript; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.md': 'text/plain; charset=utf-8',
      };
      res.writeHead(200, { 'content-type': types[ext] || 'application/octet-stream' });
      res.end(data);
    } catch {
      sendJson(res, 404, { error: 'not found' });
    }
  }

  return server;
}
