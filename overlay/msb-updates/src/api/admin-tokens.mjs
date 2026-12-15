// Токены Портала из CRM: список, выпуск, отзыв — замена bin/tokens.mjs для экрана «Клиенты и ссылки».
// Вход: сервисный токен (PORTAL_SERVICE_TOKEN). Выход: метаданные без хеша; открытый токен — только в ответе на выпуск.
// Проверка: tests/admin-tokens.test.mjs.

import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { serviceActor } from '../jobs/http.mjs';
import { storePaths } from '../store/paths.mjs';
import { readJson, readJsonBody, sendJson } from '../util.mjs';

export const TOKEN_KINDS = new Set(['install_box', 'installer_session', 'admin_publish']);
const DEFAULT_SCOPES = { install_box: ['core:read', 'ext:read'], installer_session: ['core:read', 'ext:read', 'install:empty', 'install:ext'], admin_publish: ['core:read', 'ext:read', 'core:publish', 'ext:publish'] };

function bad(code, status = 400) {
  return Object.assign(new Error(code), { code, status });
}

async function allTokens(dataDir, withSessions) {
  const dir = storePaths(dataDir).tokens;
  let names = [];
  try { names = await readdir(dir); } catch { return []; }
  const out = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const meta = await readJson(path.join(dir, name), null);
    if (!meta?.token_id) continue;
    if (!withSessions && meta.kind === 'web_session') continue;
    const { token_hash, ...rest } = meta;
    out.push(rest);
  }
  return out.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
}

export async function handleAdminTokens(req, res, url, ctx) {
  const { pathname } = url;
  if (!pathname.startsWith('/v1/admin/tokens')) return false;
  if (!serviceActor(ctx, req)) {
    sendJson(res, 401, { error: 'unauthorized' });
    return true;
  }
  try {
    if (req.method === 'GET' && pathname === '/v1/admin/tokens') {
      const records = await allTokens(ctx.config.dataDir, url.searchParams.get('sessions') === '1');
      sendJson(res, 200, { records, scopes: [...ctx.auth.ALL_SCOPES], kinds: [...TOKEN_KINDS] });
      return true;
    }
    if (req.method === 'POST' && pathname === '/v1/admin/tokens') {
      const body = await readJsonBody(req);
      const tg = Number(body.tg_user_id);
      if (!Number.isSafeInteger(tg) || tg <= 0) throw bad('bad_tg');
      const kind = String(body.kind || 'install_box');
      if (!TOKEN_KINDS.has(kind)) throw bad('bad_kind');
      let scopes = Array.isArray(body.scopes) && body.scopes.length ? body.scopes.map((s) => String(s).trim()) : DEFAULT_SCOPES[kind];
      if (scopes.some((s) => !ctx.auth.ALL_SCOPES.has(s))) throw bad('bad_scope');
      if (kind === 'admin_publish') scopes = [...new Set([...scopes, 'core:publish', 'ext:publish'])];
      const { token, meta } = await ctx.auth.issueToken({ tgUserId: tg, kind, scopes: [...new Set(scopes)] });
      const { token_hash, ...rest } = meta;
      sendJson(res, 201, { token, meta: rest });
      return true;
    }
    if (req.method === 'POST' && pathname === '/v1/admin/tokens/revoke') {
      const body = await readJsonBody(req);
      const tokenId = String(body.token_id || '');
      if (!/^tok_[a-f0-9]{24}$/.test(tokenId)) throw bad('not_found', 404);
      const meta = await ctx.auth.revoke(tokenId);
      if (!meta) throw bad('not_found', 404);
      sendJson(res, 200, meta);
      return true;
    }
    sendJson(res, 404, { error: 'not_found' });
    return true;
  } catch (err) {
    sendJson(res, err.status || 400, { error: err.code || 'bad_request' });
    return true;
  }
}
