// Пулы: контроль, пополнение, снятие брони, удаление свободных записей, площадка пула.
// Вход: запрос с токеном сервиса. Выход: записи без секретов, площадка без токена.
// Проверка: tests/provision.test.mjs, tests/pools.test.mjs.

import { serviceActor } from '../jobs/http.mjs';
import { exchangeNetangelsToken } from '../hoster/netangels.mjs';
import { telegramBotUsername } from '../payments/provision.mjs';
import { readJsonBody, sendJson } from '../util.mjs';

const KINDS = new Set(['servers', 'models', 'bots']);

async function verifyPlatform(ctx, platform) {
  if (platform.provider !== 'netangels') return;
  const exchange = ctx.exchange || exchangeNetangelsToken;
  try {
    if (!(await exchange(platform.token))) throw new Error('netangels token missing');
  } catch {
    throw Object.assign(new Error('hoster_rejected'), { code: 'hoster_rejected', status: 400 });
  }
}

import { retryWaiting } from '../payments/provision.mjs';

// Пополнение пула или площадки сразу подхватывает заказы no_server, no_model и no_bot.
async function refill(ctx) {
  await retryWaiting({ ...ctx, at: new Date() }).catch(() => []);
}

export async function handlePools(req, res, url, ctx) {
  const { pathname } = url;
  if (!pathname.startsWith('/v1/pools')) return false;
  if (!ctx.pools) {
    sendJson(res, 503, { error: 'pool_off' });
    return true;
  }
  if (!serviceActor(ctx, req)) {
    sendJson(res, 401, { error: 'unauthorized' });
    return true;
  }
  try {
    if (req.method === 'GET' && pathname === '/v1/pools') {
      const summary = await ctx.pools.summary();
      if (ctx.agentAuth) summary.auths = await ctx.agentAuth.summary();
      sendJson(res, 200, summary);
      return true;
    }
    if (pathname.startsWith('/v1/pools/auths')) {
      if (!ctx.agentAuth) {
        sendJson(res, 503, { error: 'auth_store_off' });
        return true;
      }
      // Вход агента на сервере Портала: сессии. Та же авторизация (токен сервиса), что у остальных /v1/pools.
      if (pathname === '/v1/pools/auths/login' || pathname.startsWith('/v1/pools/auths/login/')) {
        const logins = ctx.loginSessions;
        if (!logins) {
          sendJson(res, 503, { error: 'login_off' });
          return true;
        }
        if (req.method === 'POST' && pathname === '/v1/pools/auths/login') {
          const body = await readJsonBody(req);
          const started = await logins.start({ ...body, onSuccess: () => refill(ctx) });
          sendJson(res, 201, started);
          return true;
        }
        if (req.method === 'GET' && pathname === '/v1/pools/auths/login') {
          sendJson(res, 200, { sessions: logins.list(url.searchParams.get('actor')) });
          return true;
        }
        const m = /^\/v1\/pools\/auths\/login\/([A-Za-z0-9_-]{4,80})(?:\/(input|cancel))?$/.exec(pathname);
        if (m) {
          const [, sessionId, action] = m;
          if (req.method === 'GET' && !action) {
            sendJson(res, 200, logins.get(sessionId, url.searchParams.get('actor')));
            return true;
          }
          if (req.method === 'POST' && action === 'input') {
            const body = await readJsonBody(req);
            sendJson(res, 200, logins.input(sessionId, body.code, body.actor ? String(body.actor) : null));
            return true;
          }
          if (req.method === 'POST' && action === 'cancel') {
            const body = await readJsonBody(req);
            sendJson(res, 200, await logins.cancel(sessionId, body.actor ? String(body.actor) : null));
            return true;
          }
        }
        sendJson(res, 404, { error: 'not_found' });
        return true;
      }
      if (req.method === 'GET' && pathname === '/v1/pools/auths') {
        sendJson(res, 200, { records: await ctx.agentAuth.list(), summary: await ctx.agentAuth.summary() });
        return true;
      }
      if (req.method === 'POST' && pathname === '/v1/pools/auths') {
        const added = await ctx.agentAuth.add(await readJsonBody(req));
        await refill(ctx);
        sendJson(res, 201, added);
        return true;
      }
      if (req.method === 'POST' && pathname === '/v1/pools/auths/release') {
        const body = await readJsonBody(req);
        const row = await ctx.agentAuth.release(body.id, { force: body.force === true });
        await refill(ctx);
        sendJson(res, 200, row);
        return true;
      }
      if (req.method === 'POST' && pathname === '/v1/pools/auths/remove') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await ctx.agentAuth.remove(body.id));
        return true;
      }
      sendJson(res, 404, { error: 'not_found' });
      return true;
    }
    if (pathname === '/v1/pools/platform') {
      if (req.method === 'GET') {
        sendJson(res, 200, await ctx.pools.platform());
        return true;
      }
      if (req.method === 'POST') {
        const body = await readJsonBody(req);
        const platform = await ctx.pools.setPlatform(body, (clean) => verifyPlatform(ctx, clean));
        await refill(ctx);
        sendJson(res, 200, platform);
        return true;
      }
      if (req.method === 'DELETE') {
        sendJson(res, 200, await ctx.pools.clearPlatform());
        return true;
      }
    }
    if (req.method === 'POST' && pathname === '/v1/pools/servers/reserve') {
      const body = await readJsonBody(req);
      const row = await ctx.pools.reserveServer(body.id, body.reserved_for ?? null);
      await refill(ctx);
      sendJson(res, 200, row);
      return true;
    }
    if (req.method === 'POST' && pathname === '/v1/pools/tag') {
      const body = await readJsonBody(req);
      const installationId = String(body.installation_id || '');
      const tag = body.tag == null || body.tag === '' ? null : String(body.tag).trim().toLowerCase();
      if (!installationId || !ctx.clients) throw Object.assign(new Error('no_installation'), { code: 'no_installation', status: 400 });
      if (tag && !/^[^\s:]{1,100}$/.test(tag)) throw Object.assign(new Error('bad_tag'), { code: 'bad_tag', status: 400 });
      const rec = await ctx.clients.getInstallation(installationId);
      if (!rec) throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 });
      await ctx.clients.updateInstallation(installationId, { reserve_tag: tag });
      await refill(ctx);
      sendJson(res, 200, { installation_id: installationId, reserve_tag: tag });
      return true;
    }
    if (req.method === 'GET' && /^\/v1\/pools\/(servers|models|bots)$/.test(pathname)) {
      const kind = pathname.slice('/v1/pools/'.length);
      sendJson(res, 200, { records: await ctx.pools.list(kind) });
      return true;
    }
    if (req.method === 'POST' && pathname === '/v1/pools/servers') {
      const added = await ctx.pools.addServer(await readJsonBody(req));
      await refill(ctx);
      sendJson(res, 201, added);
      return true;
    }
    if (req.method === 'POST' && pathname === '/v1/pools/models') {
      const added = await ctx.pools.addModel(await readJsonBody(req));
      await refill(ctx);
      sendJson(res, 201, added);
      return true;
    }
    if (req.method === 'POST' && pathname === '/v1/pools/bots') {
      const body = await readJsonBody(req);
      let username = body.username || '';
      if (!username && typeof body.secret === 'string' && /^\d+:/.test(body.secret.trim())) {
        const lookup = ctx.telegramGetMe || ((token) => telegramBotUsername(token));
        username = await lookup(body.secret.trim()) || '';
      }
      const added = await ctx.pools.addBot({ ...body, username });
      await refill(ctx);
      sendJson(res, 201, added);
      return true;
    }
    if (req.method === 'POST' && (pathname === '/v1/pools/release' || pathname === '/v1/pools/remove')) {
      const body = await readJsonBody(req);
      const kind = KINDS.has(body.kind) ? body.kind : '';
      if (!kind) {
        sendJson(res, 400, { error: 'bad_pool' });
        return true;
      }
      if (pathname === '/v1/pools/remove') {
        sendJson(res, 200, await ctx.pools.remove(kind, body.id));
        return true;
      }
      const released = await ctx.pools.release(kind, body.installation_id);
      if (released.released && kind === 'servers' && ctx.clients) {
        await ctx.clients.updateInstallation(String(body.installation_id || ''), {
          host: null,
          pool_server_id: null,
          status: 'no_server',
          error: 'pool_released',
        });
      }
      sendJson(res, 200, released);
      return true;
    }
  } catch (err) {
    sendJson(res, err.status || 400, { error: err.code || 'bad_pool' });
    return true;
  }
  return false;
}
