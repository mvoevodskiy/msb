import { timingSafeEqual } from 'node:crypto';

import { deleteEnvKey, setEnvKey } from '../env/store.mjs';
import profile from '../../shared/profile.cjs';

const START = /^\/start(?:@[A-Za-z0-9_]+)?\s+([A-Za-z0-9_-]{16,64})\s*$/;

export const CLAIM_KEY = 'MSB_ADMIN_CLAIM';

export function claimPending(cfg, env = process.env) {
  return !cfg.adminId && Boolean(String(env[CLAIM_KEY] || '').trim());
}

function sameToken(given, expected) {
  const a = Buffer.from(String(given));
  const b = Buffer.from(String(expected));
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function persistAdmin(adminId, env = process.env) {
  await setEnvKey('ADMIN_ID', String(adminId), env, { internal: true });
  await deleteEnvKey(CLAIM_KEY, env);
}

// Сообщает Порталу, кто стал владельцем. Токен установки уже лежит в окружении бота.
export async function reportAdmin(adminId, env = process.env, fetchImpl = globalThis.fetch) {
  const base = String(profile.envValue(env, 'MSB_UPDATES_URL') || '').replace(/\/+$/, '');
  const token = String(profile.envValue(env, 'MSB_UPDATES_TOKEN') || '');
  if (!base || !token || typeof fetchImpl !== 'function') return { ok: false, skipped: true };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const res = await fetchImpl(base + '/v1/service/admin', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({ admin_tg_user_id: adminId }),
        signal: AbortSignal.timeout(10000),
      });
      if (res.ok || res.status === 409) return { ok: res.ok, status: res.status };
      if (res.status < 500) return { ok: false, status: res.status };
    } catch {
      // сеть: пробуем ещё раз
    }
    await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
  }
  return { ok: false };
}

// Первый, кто запустит бота по одноразовой ссылке t.me/<bot>?start=<OTT>, становится ADMIN_ID.
export function adminClaim(cfg, deps = {}) {
  const env = deps.env || process.env;
  const persist = deps.persist || ((id) => persistAdmin(id, env));
  const report = deps.report || ((id) => reportAdmin(id, env));
  const log = deps.log || console;
  let busy = false;
  let used = false;
  return async (ctx, next) => {
    if (cfg.adminId || used) return next();
    const expected = String(env[CLAIM_KEY] || '').trim();
    const match = START.exec(String(ctx.message?.text || ''));
    if (!expected || !match || ctx.chat?.type !== 'private' || !sameToken(match[1], expected)) return next();
    const uid = Number(ctx.from?.id);
    if (!Number.isSafeInteger(uid) || uid <= 0 || ctx.from?.is_bot) return next();
    if (busy) return undefined;
    busy = true;
    try {
      await persist(uid);
      used = true;
      cfg.adminId = uid;
      env.ADMIN_ID = String(uid);
      delete env[CLAIM_KEY];
    } catch (err) {
      log.error?.('[admin-claim] не удалось сохранить владельца: ' + (err?.message || err));
      await ctx.reply('Не удалось сохранить владельца бота. Попробуйте открыть ссылку ещё раз чуть позже.');
      return undefined;
    } finally {
      busy = false;
    }
    log.info?.('[admin-claim] владелец бота назначен: ' + uid);
    Promise.resolve()
      .then(() => report(uid))
      .catch((err) => log.error?.('[admin-claim] Портал не принял владельца: ' + (err?.message || err)));
    await ctx.reply('Готово: вы — владелец этого бота. Ссылка запуска больше не действует, другие пользователи доступа не получат.');
    return next();
  };
}
