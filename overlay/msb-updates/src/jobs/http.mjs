// HTTP сервиса заданий. Вход: запрос и сервис. Выход: ответ JSON, либо false если путь чужой.
// Токен установки в ответ списка заданий не попадает. Проверка: tests/jobs.test.mjs.

import { timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { isInstallerAdmin } from '../config.mjs';
import { readJsonBody, sendJson } from '../util.mjs';
import { filesForToken } from './archive.mjs';
import { readNotices } from './clock.mjs';
import { acceptGrant } from '../payments/access.mjs';
import { acceptAdminClaim } from '../payments/provision.mjs';

export function serviceActor(ctx, req) {
  const expected = String(ctx.config?.portalServiceToken || '');
  const match = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization || ''));
  const got = match?.[1] || '';
  if (!expected || !got || expected.length !== got.length) return null;
  const left = Buffer.from(expected);
  const right = Buffer.from(got);
  if (left.length !== right.length || !timingSafeEqual(left, right)) return null;
  return { service: true, tg_user_id: 0 };
}

export async function handleJobs(req, res, url, ctx) {
  const jobs = ctx.jobs;
  if (!jobs) return false;
  const { pathname } = url;
  if (!pathname.startsWith('/v1/jobs') && !pathname.startsWith('/v1/service/')) return false;

  if (req.method === 'POST' && pathname === '/v1/jobs/grants') {
    if (!serviceActor(ctx, req)) {
      sendJson(res, 401, { error: 'unauthorized' });
      return true;
    }
    try {
      const body = await readJsonBody(req);
      sendJson(res, 200, await acceptGrant(ctx, body));
    } catch (err) {
      sendJson(res, err.status || 400, { error: err.code || 'bad_grant' });
    }
    return true;
  }

  if (req.method === 'GET' && pathname === '/v1/jobs/numbers') {
    sendJson(res, 200, await jobs.readNumbers());
    return true;
  }

  if (req.method === 'PUT' && pathname === '/v1/jobs/numbers') {
    if (!isInstallerAdmin(ctx.config.adminIds, ctx.meta?.tg_user_id)) {
      sendJson(res, 403, { error: 'forbidden' });
      return true;
    }
    const body = await readJsonBody(req);
    sendJson(res, 200, await jobs.writeNumbers(body));
    return true;
  }

  if (req.method === 'POST' && pathname === '/v1/jobs') {
    if (!ctx.meta && !serviceActor(ctx, req)) {
      sendJson(res, 401, { error: 'unauthorized' });
      return true;
    }
    try {
      const body = await readJsonBody(req);
      let job = await jobs.enqueue(body);
      if (job.type === 'tariff_activate') job = await jobs.complete(job.id);
      sendJson(res, 200, { job });
    } catch (err) {
      sendJson(res, 400, { error: err.code || 'bad_job' });
    }
    return true;
  }

  const installationMatch = pathname.match(/^\/v1\/jobs\/installations\/([^/]+)$/);
  if (req.method === 'GET' && installationMatch) {
    if (!ctx.meta && !serviceActor(ctx, req)) {
      sendJson(res, 401, { error: 'unauthorized' });
      return true;
    }
    const sub = await jobs.subscription(decodeURIComponent(installationMatch[1]));
    sendJson(res, 200, sub || { tariff_id: null, period_end: null, version: null });
    return true;
  }

  if (req.method === 'GET' && pathname === '/v1/jobs/notices') {
    if (!ctx.meta && !serviceActor(ctx, req)) {
      sendJson(res, 401, { error: 'unauthorized' });
      return true;
    }
    const result = { notices: await readNotices(ctx.config.dataDir) };
    if (url.searchParams.get('subscriptions') === '1' && serviceActor(ctx, req)) {
      result.subscriptions = await jobs.listSubscriptions();
    }
    sendJson(res, 200, result);
    return true;
  }

  if (req.method === 'GET' && pathname === '/v1/jobs') {
    if (!ctx.meta) {
      sendJson(res, 401, { error: 'unauthorized' });
      return true;
    }
    sendJson(res, 200, { jobs: await jobs.listPending() });
    return true;
  }

  // Бот сообщает Telegram ID админа, привязанного по одноразовой ссылке. Токен установки — MSB_UPDATES_TOKEN.
  if (req.method === 'POST' && pathname === '/v1/service/admin') {
    let view;
    try {
      view = await jobs.viewByToken(installationToken(req, url));
    } catch (err) {
      sendJson(res, 404, { error: err.code || 'unknown_token' });
      return true;
    }
    try {
      const body = await readJsonBody(req);
      const result = await acceptAdminClaim({ ...ctx, installationId: view.installation_id, adminId: body.admin_tg_user_id });
      sendJson(res, 200, { ok: true, installation_id: view.installation_id, admin_bound: result?.admin_bound === true });
    } catch (err) {
      sendJson(res, err.status || 400, { error: err.code || 'bad_admin' });
    }
    return true;
  }

  if (req.method === 'GET' && pathname === '/v1/service/delivery') {
    try {
      const view = await jobs.viewByToken(installationToken(req, url));
      sendJson(res, 200, view);
    } catch (err) {
      sendJson(res, 404, { error: err.code || 'unknown_token' });
    }
    return true;
  }

  const blobMatch = pathname.match(/^\/v1\/service\/archive\/blobs\/([a-f0-9]{64})$/);
  if (req.method === 'GET' && (pathname === '/v1/service/archive' || blobMatch)) {
    await sendArchive(req, res, url, ctx, blobMatch?.[1] || null);
    return true;
  }

  return false;
}

function installationToken(req, url) {
  const match = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization || ''));
  return match?.[1] || url.searchParams.get('token') || '';
}

async function sendArchive(req, res, url, ctx, sha) {
  const jobs = ctx.jobs;
  let view;
  try {
    view = await jobs.viewByToken(installationToken(req, url));
  } catch (err) {
    sendJson(res, 404, { error: err.code || 'unknown_token' });
    return;
  }
  let allowed;
  try {
    const manifest = ctx.releases ? await ctx.releases.latest('core') : null;
    if (!manifest) {
      sendJson(res, view.updates ? 404 : 403, { error: view.updates ? 'no_release' : 'archive_refused' });
      return;
    }
    allowed = filesForToken(manifest, view);
  } catch (err) {
    sendJson(res, err.code === 'archive_refused' ? 403 : 404, { error: err.code || 'archive_refused' });
    return;
  }
  if (!sha) {
    sendJson(res, 200, allowed);
    return;
  }
  const file = allowed.files.find((item) => item.sha256 === sha);
  const blob = file && ctx.releases ? ctx.releases.openBlob(sha) : null;
  if (!blob) {
    sendJson(res, 404, { error: 'not_found' });
    return;
  }
  const st = await fsp.stat(blob);
  res.writeHead(200, {
    'content-type': 'application/octet-stream',
    'content-length': st.size,
  });
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(blob);
    stream.on('error', reject);
    res.on('error', reject);
    stream.pipe(res);
    res.on('finish', resolve);
  });
}
