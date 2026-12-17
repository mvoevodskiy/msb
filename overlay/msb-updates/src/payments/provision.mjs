// После CONFIRMED отложенной оплаты сайта выбирает ветку тарифа.
// start и full — один путь (install_same_as: full): ключ хостинга или SSH, затем system_setup.
// max — занимает свободный сервер пула либо создаёт машину по токену площадки пула.
// Токен бота клиент присылает или пропускает: тогда бот из пула.
// bot_install не ждёт Telegram ID владельца: в бота уходит одноразовый токен (OTT) привязки.
// Кто первым запустит бота по ссылке t.me/<бот>?start=<OTT>, тот и админ.
// Подписка модели для max берётся только после bot_install и доставляется на сервер.
// Пустой пул задание не ставит. Повтор заказа не занимает второй ресурс и не ставит второе SSH-намерение.
// Проверка: tests/provision.test.mjs, tests/autoinstall.test.mjs.

import { randomBytes } from 'node:crypto';
import { buildHostBindScript } from '../bot/access-script.mjs';
import { INSTALL_SECRET_ACCOUNT, POOL_PLATFORM_ACCOUNT } from '../hoster/credentials.mjs';
import { exchangeNetangelsToken } from '../hoster/netangels.mjs';
import { isTelegramBotToken } from '../store/clients.mjs';
import { AGENT_AUTH } from '../pools/agent-auth.mjs';
import { isRefCode, refReserveKey } from '../pools/ref.mjs';
import { settleReady } from './access.mjs';

const locks = new Map();

function coded(status, code) {
  return Object.assign(new Error(code), { code, status });
}

function lockInstall(installationId, task) {
  const prev = locks.get(installationId) || Promise.resolve();
  const run = prev.then(task, task);
  locks.set(installationId, run.then(() => undefined, () => undefined));
  return run;
}

export function installBranch(tariffId) {
  if (tariffId === 'start' || tariffId === 'full') return 'client';
  if (tariffId === 'max') return 'pool';
  return null;
}

/** Одноразовый токен привязки админа. Подходит для параметра /start (A-Z a-z 0-9 _ -, до 64). */
export function newClaimToken() {
  return randomBytes(24).toString('base64url');
}

export function isClaimToken(value) {
  return /^[A-Za-z0-9_-]{16,64}$/.test(String(value || ''));
}

export function botStartLink(username, token) {
  const name = String(username || '').replace(/^@/, '');
  if (!/^[A-Za-z0-9_]{5,64}$/.test(name)) return '';
  if (!token) return `https://t.me/${name}`;
  if (!isClaimToken(token)) return '';
  return `https://t.me/${name}?start=${token}`;
}

/** getMe по токену бота. Возвращает username, null при сетевой ошибке; неверный токен — bad_token. */
export async function telegramBotUsername(token, fetchImpl = fetch) {
  let response;
  try {
    response = await fetchImpl(`https://api.telegram.org/bot${token}/getMe`);
  } catch {
    return null;
  }
  if (response.status === 401 || response.status === 404) throw coded(400, 'bad_token');
  const body = await response.json().catch(() => null);
  if (body?.ok === false && (body.error_code === 401 || body.error_code === 404)) throw coded(400, 'bad_token');
  const name = body?.result?.username;
  return typeof name === 'string' && /^[A-Za-z0-9_]{5,64}$/.test(name) ? name : null;
}

async function usernameOf(ctx, token) {
  const lookup = ctx.telegramGetMe || ((value) => telegramBotUsername(value, ctx.fetchImpl || fetch));
  return lookup(token);
}

export function setupLink(siteHost, installationId, tariffId) {
  const host = String(siteHost || 'aide.win').trim().toLowerCase();
  const name = /^[a-z0-9.-]+$/.test(host) ? host : 'aide.win';
  const url = new URL(`https://${name}/install`);
  url.searchParams.set('id', installationId);
  if (tariffId) url.searchParams.set('plan', tariffId);
  return url.href;
}

// Названия тарифов как на сайте aide.win (content/tariffs.yaml).
export const TARIFF_NAMES = Object.freeze({ start: 'Старт', full: 'Только бот', max: 'Максимальный' });

export function setupLetter(url, tariffId = '') {
  const name = TARIFF_NAMES[String(tariffId || '')] || '';
  const lines = [
    'Здравствуйте!',
    '',
    'Оплата прошла, спасибо, что выбрали Aide.',
  ];
  if (name) lines.push('', `Тариф: ${name}`);
  lines.push(
    '',
    'Продолжите настройку по ссылке:',
    url,
    '',
    'По ссылке откроется страница настройки: там видно, как идёт установка, и там же появится кнопка запуска бота.',
    '',
    'Если что-то не получится, напишите в поддержку: m@aide.win или в Telegram @aide_assistantbot.',
    '',
    'Команда Aide',
  );
  return {
    subject: name ? `Настройка Aide — тариф «${name}»` : 'Настройка Aide',
    text: lines.join('\n'),
  };
}

async function notifySetupLink(ctx, installationId, tariffId) {
  if (!ctx.bus?.publish) return;
  const letter = setupLetter(setupLink(ctx.siteHost || ctx.config?.siteHost, installationId, tariffId), tariffId);
  try {
    await ctx.bus.publish({
      id: `${installationId}:setup`,
      kind: 'setup',
      installationId,
      subject: letter.subject,
      text: letter.text,
    });
  } catch { /* Оплата уже принята. Следующее подтверждение повторит письмо. */ }
}

function missingOf(rec) {
  if (!rec) return [];
  const missing = [];
  if (installBranch(rec.tariff_id) === 'client' && !rec.setup_job_id && !rec.host) missing.push('server');
  if (rec.bot_installed !== true && !rec.bot_secret && !rec.pool_bot_id) missing.push('bot');
  return missing;
}

function view(rec) {
  if (!rec) return null;
  return {
    status: rec.status || '',
    error: rec.error || '',
    tariff_id: rec.tariff_id || '',
    missing: missingOf(rec),
    bot_username: rec.bot_username || '',
    admin_bound: Number(rec.admin_tg_user_id) > 0,
  };
}

/** Статус установки для сайта. Ссылка с OTT есть, только пока бот стоит, а админ не привязан. */
export async function provisionView(ctx, installationId) {
  const rec = await ctx.clients?.getInstallation(String(installationId || ''));
  const out = view(rec);
  if (!out) return null;
  out.start_link = '';
  out.bot_link = '';
  if (rec.bot_installed === true && rec.bot_username) {
    if (out.admin_bound) {
      out.bot_link = botStartLink(rec.bot_username, '');
    } else if (ctx.secrets) {
      const saved = await ctx.secrets.read(rec.id).catch(() => null);
      out.start_link = saved?.admin_claim ? botStartLink(rec.bot_username, saved.admin_claim) : '';
    }
  }
  return out;
}

const ENDED = new Set(['failed', 'refunded', 'removed', 'deleted', 'delete_queued']);

function ipv4Parts(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((n) => n <= 255) ? parts : null;
}

/** Адрес, на который можно ходить по SSH с Портала: не loopback, не link-local, не частная сеть. */
export function isPublicHost(value) {
  const host = String(value || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return false;
  const v4 = ipv4Parts(host);
  if (v4) {
    const [a, b] = v4;
    if (a === 0 || a === 10 || a === 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a >= 224) return false;
    return true;
  }
  if (host.includes(':')) {
    if (host === '::' || host === '::1') return false;
    if (/^fe[89ab]/.test(host)) return false;
    if (/^f[cd]/.test(host)) return false;
    if (host.startsWith('::ffff:')) return isPublicHost(host.slice(7));
    return /^[0-9a-f:]+$/.test(host);
  }
  return /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host);
}

function safeHost(value) {
  const host = String(value || '').trim();
  if (!host || host.length > 253 || /\s/.test(host) || !/^[A-Za-z0-9_.:-]+$/.test(host)) return '';
  return isPublicHost(host) ? host : '';
}

async function hostOwner(clients, host, installationId) {
  if (!clients?.listInstallations) return null;
  const rows = await clients.listInstallations();
  return rows.find((item) => item.id !== installationId && item.host === host && !ENDED.has(item.status)) || null;
}

function sshUser(value) {
  const name = String(value || 'root').trim();
  return /^[a-z_][a-z0-9_-]{0,31}$/.test(name) ? name : '';
}

function hosterCode(err) {
  const match = String(err?.message || '').match(/netangels token (\d{3})/);
  if (match) return `netangels_${match[1]}`;
  if (String(err?.message || '').includes('token missing')) return 'netangels_token_missing';
  return 'hoster_rejected';
}

async function queueOnce(jobs, intents, installationId, type, payload) {
  if (intents) {
    const rows = await intents.listByInstallation(installationId);
    // Упавшее намерение не мешает повтору: ставим новое задание.
    if (rows.some((item) => item.type === type && item.status !== 'failed')) return { already: true };
  }
  if (jobs?.listFor) {
    const queued = (await jobs.listFor(installationId, type)).filter((job) => job.status === 'queued' || job.status === 'running');
    if (queued.length) return queued[0];
  }
  if (!jobs) return null;
  return jobs.enqueue({
    type,
    installation_id: installationId,
    source: 'auto',
    payload: payload || {},
  });
}

async function rememberJob(clients, installationId, field, job) {
  if (!job?.id) return;
  await clients.updateInstallation(installationId, { [field]: job.id });
}

async function poolPlatform(ctx) {
  if (!ctx.pools?.platform) return null;
  const platform = await ctx.pools.platform();
  return platform?.enabled ? platform : null;
}

/** Ключи брони заказа: установка, e-mail и чат Telegram из контактов, метка reserve_tag установки. */
export async function reserveKeys(ctx, installationId) {
  const keys = ['installation:' + installationId];
  const contact = ctx.contacts?.get ? await ctx.contacts.get(installationId).catch(() => null) : null;
  if (contact?.email) keys.push('email:' + String(contact.email).trim().toLowerCase());
  if (contact?.telegram_chat_id) keys.push('tg:' + String(contact.telegram_chat_id));
  const rec = await ctx.clients?.getInstallation(installationId);
  if (rec?.reserve_tag) keys.push('tag:' + String(rec.reserve_tag).trim().toLowerCase());
  const refKey = refReserveKey(rec?.reserve_ref);
  if (refKey && !keys.includes(refKey)) keys.push(refKey);
  return keys;
}

// Код ссылки с сайта не нашёл свой сервер (занят, снят, удалён): клиент не остаётся без услуги, владельцу — сообщение.
async function alertRefMiss(ctx, installationId, ref, outcome) {
  if (!ref) return;
  await ctx.alertOwner?.('ref-miss:' + ref,
    'Код брони ' + ref + ' не нашёл свой сервер для установки ' + installationId + ': ' + outcome + '.').catch?.(() => {});
}

// Сервер «Максимума»: забронированный под этот заказ сервер пула (в любом режиме),
// затем общий сервер пула (без площадки или в fallback), затем новая машина по токену площадки.
async function placeMaxServer(ctx, installationId, tariffId) {
  const platform = await poolPlatform(ctx);
  let server = null;
  const known = await ctx.clients.getInstallation(installationId);
  const ref = isRefCode(known?.reserve_ref) ? String(known.reserve_ref).toLowerCase() : '';
  if (known?.archived_at) return view(known);
  // Архивной установке ресурсы пула не выдаются.
  if (ctx.pools && !known?.archived_at) {
    server = await ctx.pools.claimServer(installationId, {
      keys: await reserveKeys(ctx, installationId),
      general: !platform || platform.mode === 'fallback',
    });
  }
  if (ref && server?.reserved_for !== 'tag:' + ref) {
    await alertRefMiss(ctx, installationId, ref, server ? 'выдан другой сервер пула' : platform ? 'машина создаётся на площадке' : 'свободных серверов нет');
  }
  if (!server && platform) {
    await ctx.clients.updateInstallation(installationId, {
      status: 'creating',
      error: null,
      host: null,
      provider: platform.provider,
      provider_server_id: null,
      platform_account_id: POOL_PLATFORM_ACCOUNT,
      tariff_id: tariffId,
      provision_started: true,
    });
    const job = await queueOnce(ctx.jobs, ctx.intents, installationId, 'system_setup');
    await rememberJob(ctx.clients, installationId, 'setup_job_id', job);
    return view(await ctx.clients.getInstallation(installationId));
  }
  if (!server) {
    await ctx.clients.updateInstallation(installationId, {
      status: 'no_server',
      error: 'pool_empty',
      tariff_id: tariffId,
      provision_started: true,
    });
    return view(await ctx.clients.getInstallation(installationId));
  }
  await ctx.clients.updateInstallation(installationId, {
    status: 'creating',
    error: null,
    host: server.host,
    port: server.port || 22,
    ssh_user: server.ssh_user || 'root',
    provider: server.provider || 'pool',
    provider_server_id: server.provider_server_id || null,
    pool_server_id: server.id,
    tariff_id: tariffId,
    provision_started: true,
  });
  const job = await queueOnce(ctx.jobs, ctx.intents, installationId, 'system_setup');
  await rememberJob(ctx.clients, installationId, 'setup_job_id', job);
  return view(await ctx.clients.getInstallation(installationId));
}

export async function startPaidInstall(ctx) {
  const row = ctx.row;
  if (!row || row.status !== 'confirmed' || row.defer !== true || row.renewal === true) return null;
  const branch = installBranch(row.tariff_id);
  if (!branch || !ctx.clients) return null;
  const installationId = String(row.installation_id || '');
  if (!installationId) return null;
  const existing = await ctx.clients.getInstallation(installationId);
  // Автоматика ведёт только заказы сайта. Ручные установки CRM сюда не попадают.
  if (existing && existing.origin !== 'site') return null;
  return lockInstall(installationId, async () => {
    await notifySetupLink(ctx, installationId, row.tariff_id);
    let rec = await ctx.clients.ensureInstallation({
      id: installationId,
      origin: 'site',
      tariff_id: row.tariff_id,
      status: 'paid',
      provider: branch === 'client' ? 'netangels' : null,
    });
    // Код брони из ссылки с сайта едет в платёжной строке: запоминаем его на установке до выбора сервера.
    const orderRef = isRefCode(row.ref) ? String(row.ref).toLowerCase() : '';
    if (orderRef && rec.reserve_ref !== orderRef) rec = await ctx.clients.updateInstallation(installationId, { reserve_ref: orderRef });
    if (rec.provision_started) {
      if (branch === 'pool' && rec.status === 'no_server' && !rec.host && !rec.setup_job_id) {
        return placeMaxServer(ctx, installationId, row.tariff_id);
      }
      if (rec.status === 'creating' && !rec.setup_job_id) {
        const job = await queueOnce(ctx.jobs, ctx.intents, installationId, 'system_setup');
        await rememberJob(ctx.clients, installationId, 'setup_job_id', job);
        rec = await ctx.clients.getInstallation(installationId);
      }
      return view(rec);
    }
    if (branch === 'client') {
      await ctx.clients.updateInstallation(installationId, {
        status: 'awaiting_server',
        error: null,
        provider: 'netangels',
        tariff_id: row.tariff_id,
        provision_started: true,
      });
      return view(await ctx.clients.getInstallation(installationId));
    }
    return placeMaxServer(ctx, installationId, row.tariff_id);
  });
}

export async function acceptHostToken(ctx) {
  const installationId = String(ctx.installationId || '');
  const token = String(ctx.token || '').trim();
  if (!installationId) throw coded(400, 'no_installation');
  if (!token || /\s/.test(token)) throw coded(400, 'bad_platform_token');
  if (isTelegramBotToken(token)) throw coded(400, 'bot_token_refused');
  if (!ctx.clients || !ctx.secrets) throw coded(503, 'installer_unavailable');
  return lockInstall(installationId, async () => {
    const rec = await ctx.clients.getInstallation(installationId);
    if (!rec || rec.origin !== 'site') throw coded(404, 'not_found');
    if (installBranch(rec.tariff_id) !== 'client') throw coded(409, 'bad_branch');
    if (rec.setup_job_id) return view(rec);
    const exchange = ctx.exchange || exchangeNetangelsToken;
    try {
      const bearer = await exchange(token);
      if (!bearer) throw new Error('netangels token missing');
    } catch (err) {
      await ctx.clients.updateInstallation(installationId, { status: 'hoster_error', error: hosterCode(err) });
      return view(await ctx.clients.getInstallation(installationId));
    }
    await ctx.secrets.write(installationId, { provider: 'netangels', token });
    const job = await queueOnce(ctx.jobs, ctx.intents, installationId, 'system_setup');
    await ctx.clients.updateInstallation(installationId, {
      status: 'creating',
      error: null,
      provider: 'netangels',
      platform_account_id: INSTALL_SECRET_ACCOUNT,
      setup_job_id: job?.id || 'held',
    });
    return view(await ctx.clients.getInstallation(installationId));
  });
}

async function rememberedBotToken(ctx, installationId) {
  const cached = ctx.secretBox?.peek(installationId) || null;
  if (cached) return cached;
  const saved = ctx.secrets ? await ctx.secrets.read(installationId) : null;
  const token = saved?.bot_token || null;
  if (token && ctx.secretBox) ctx.secretBox.put(installationId, token);
  return token;
}

/** OTT привязки создаётся один раз на установку и живёт в секрете установки. */
async function ensureClaim(ctx, installationId) {
  if (!ctx.secrets) return null;
  const saved = await ctx.secrets.read(installationId);
  if (saved?.admin_claim) return saved.admin_claim;
  if (saved?.admin_claimed) return null;
  const claim = newClaimToken();
  await ctx.secrets.write(installationId, { admin_claim: claim });
  return claim;
}

async function queueBotIfReady(ctx, installationId) {
  const rec = await ctx.clients.getInstallation(installationId);
  if (!rec || rec.origin !== 'site' || rec.bot_installed === true || rec.bot_job_id) return view(rec);
  if (!rec.host) return view(rec);
  const token = await rememberedBotToken(ctx, installationId);
  if (!token) {
    await ctx.clients.updateInstallation(installationId, { status: 'awaiting_bot_token', error: null });
    return view(await ctx.clients.getInstallation(installationId));
  }
  const admin = Number(rec.admin_tg_user_id);
  const known = Number.isSafeInteger(admin) && admin > 0;
  if (!known) await ensureClaim(ctx, installationId);
  const job = await queueOnce(ctx.jobs, ctx.intents, installationId, 'bot_install', known ? { admin_tg_user_id: admin } : {});
  await ctx.clients.updateInstallation(installationId, {
    status: 'creating',
    error: null,
    bot_secret: true,
    bot_job_id: job?.id || 'held',
  });
  return view(await ctx.clients.getInstallation(installationId));
}

export async function noteSystemReady(ctx) {
  const installationId = String(ctx.installationId || '');
  if (!ctx.clients || !installationId) return null;
  return lockInstall(installationId, () => queueBotIfReady(ctx, installationId));
}

async function attachHost(ctx, installationId, host, user) {
  const rec = await ctx.clients.getInstallation(installationId);
  if (!rec || rec.origin !== 'site') throw coded(404, 'not_found');
  if (installBranch(rec.tariff_id) !== 'client') throw coded(409, 'bad_branch');
  if (rec.setup_job_id) {
    if (rec.host && rec.host !== host) throw coded(409, 'host_taken');
    return view(rec);
  }
  // Один активный адрес — один заказ: чужую машину к этому заказу не привязываем.
  if (await hostOwner(ctx.clients, host, installationId)) throw coded(409, 'host_taken');
  const job = await queueOnce(ctx.jobs, ctx.intents, installationId, 'system_setup');
  await ctx.clients.updateInstallation(installationId, {
    host,
    port: 22,
    ssh_user: user,
    provider: 'ssh',
    platform_account_id: null,
    status: 'creating',
    error: null,
    setup_job_id: job?.id || 'held',
  });
  return view(await ctx.clients.getInstallation(installationId));
}

export async function acceptHostAddress(ctx) {
  const installationId = String(ctx.installationId || '');
  const host = safeHost(ctx.host);
  const user = sshUser(ctx.sshUser || 'root');
  if (!installationId || !ctx.clients) throw coded(400, 'no_installation');
  if (!host) throw coded(400, 'bad_host');
  if (!user) throw coded(400, 'bad_user');
  return lockInstall(installationId, () => attachHost(ctx, installationId, host, user));
}

export async function announceHost(ctx) {
  const token = String(ctx.token || '').trim();
  const host = safeHost(ctx.host);
  const user = sshUser(ctx.sshUser || 'root');
  if (!token || !ctx.clients) throw coded(400, 'bad_bind');
  if (!host) throw coded(400, 'bad_host');
  if (!user) throw coded(400, 'bad_user');
  const rows = await ctx.clients.listInstallations();
  const rec = rows.find((item) => item.host_bind === token);
  if (!rec) throw coded(404, 'not_found');
  return lockInstall(rec.id, () => attachHost(ctx, rec.id, host, user));
}

export async function hostOffer(ctx) {
  const installationId = String(ctx.installationId || '');
  const publicKey = String(ctx.publicKey || '').trim();
  if (!installationId || !ctx.clients) throw coded(400, 'no_installation');
  if (!publicKey) throw coded(503, 'no_key');
  return lockInstall(installationId, async () => {
    const rec = await ctx.clients.getInstallation(installationId);
    if (!rec || rec.origin !== 'site') throw coded(404, 'not_found');
    if (installBranch(rec.tariff_id) !== 'client') throw coded(409, 'bad_branch');
    const hostBind = rec.host_bind || randomBytes(18).toString('hex');
    if (!rec.host_bind) await ctx.clients.updateInstallation(installationId, { host_bind: hostBind });
    const base = String(ctx.publicBaseUrl || '').replace(/\/$/, '');
    const command = base
      ? buildHostBindScript({
        publicKey,
        username: 'user',
        announceUrl: `${base}/v1/payments/host-announce`,
        bindToken: hostBind,
      })
      : buildHostBindScript({ publicKey, username: 'user' });
    return { publicKey, command, ...view(await ctx.clients.getInstallation(installationId)) };
  });
}

export async function acceptBotToken(ctx) {
  const installationId = String(ctx.installationId || '');
  const skip = ctx.skip === true;
  const token = String(ctx.token || '').trim();
  if (!installationId || !ctx.clients || !ctx.secrets) throw coded(400, 'no_installation');
  return lockInstall(installationId, async () => {
    const rec = await ctx.clients.getInstallation(installationId);
    if (!rec || rec.origin !== 'site') throw coded(404, 'not_found');
    if (rec.bot_secret || rec.pool_bot_id || rec.bot_job_id) {
      // Токен уже принят. Если машина готова, а задание не поставлено (например, после рестарта), ставим его.
      if (rec.host && rec.admin_key_installed === true && !rec.bot_job_id && rec.bot_installed !== true) {
        return queueBotIfReady(ctx, installationId);
      }
      return view(rec);
    }
    if (skip) {
      if (rec.tariff_id !== 'max') throw coded(409, 'bad_branch');
      const bot = ctx.pools && !rec.archived_at ? await ctx.pools.claimBot(installationId) : null;
      if (!bot?.secret) {
        await ctx.clients.updateInstallation(installationId, { status: 'no_bot', error: 'bot_pool_empty' });
        return view(await ctx.clients.getInstallation(installationId));
      }
      const username = bot.username || await usernameOf(ctx, bot.secret).catch(() => null);
      await ctx.secrets.write(installationId, { bot_token: bot.secret });
      if (ctx.secretBox) ctx.secretBox.put(installationId, bot.secret);
      await ctx.clients.updateInstallation(installationId, {
        bot_secret: true, pool_bot_id: bot.id, bot_username: username || null, error: null,
      });
    } else {
      if (!isTelegramBotToken(token)) throw coded(400, 'bad_token');
      const username = await usernameOf(ctx, token);
      await ctx.secrets.write(installationId, { bot_token: token });
      if (ctx.secretBox) ctx.secretBox.put(installationId, token);
      await ctx.clients.updateInstallation(installationId, { bot_secret: true, bot_username: username || null, error: null });
    }
    const fresh = await ctx.clients.getInstallation(installationId);
    if (fresh.host) return queueBotIfReady(ctx, installationId);
    return view(fresh);
  });
}

/** Бот сообщил Telegram ID того, кто запустил его по OTT. OTT гасится. */
export async function acceptAdminClaim(ctx) {
  const installationId = String(ctx.installationId || '');
  const admin = Number(ctx.adminId);
  if (!installationId || !ctx.clients) throw coded(400, 'no_installation');
  if (!Number.isSafeInteger(admin) || admin <= 0) throw coded(400, 'bad_admin');
  return lockInstall(installationId, async () => {
    const rec = await ctx.clients.getInstallation(installationId);
    if (!rec) throw coded(404, 'not_found');
    const known = Number(rec.admin_tg_user_id);
    if (Number.isSafeInteger(known) && known > 0 && known !== admin) throw coded(409, 'admin_taken');
    await ctx.clients.updateInstallation(installationId, {
      admin_tg_user_id: admin,
      admin_claimed_at: rec.admin_claimed_at || new Date().toISOString(),
    });
    if (ctx.secrets) await ctx.secrets.write(installationId, { admin_claim: null, admin_claimed: true });
    return view(await ctx.clients.getInstallation(installationId));
  });
}

export async function bindMaxModel(ctx) {
  const installationId = String(ctx.installationId || '');
  if (!ctx.clients || !installationId) return 'skip';
  return lockInstall(installationId, async () => {
    const rec = await ctx.clients.getInstallation(installationId);
    if (!rec || rec.tariff_id !== 'max' || rec.bot_installed !== true) return 'skip';
    if (!rec.pool_model_id) {
      if (!ctx.secrets || !ctx.pools) return 'waiting';
      const model = rec.archived_at ? null : await ctx.pools.claimModel(installationId);
      if (!model?.secret) {
        await ctx.clients.updateInstallation(installationId, { status: 'no_model', error: 'model_pool_empty' });
        return 'waiting';
      }
      await ctx.secrets.write(installationId, {
        model_token: model.secret,
        model_provider: model.provider || '',
        model_env: model.env_key || '',
      });
      await ctx.clients.updateInstallation(installationId, { pool_model_id: model.id, error: null });
    }
    const fresh = await ctx.clients.getInstallation(installationId);
    if (fresh.model_delivered === true) return 'already';
    const deliver = ctx.deliverModel || ctx.worker?.deliverModel;
    if (typeof deliver !== 'function') return 'bound';
    const result = await deliver(installationId).catch((err) => ({ ok: false, error: err?.code || 'model_delivery_failed' }));
    if (!result?.ok) {
      await ctx.clients.updateInstallation(installationId, {
        status: 'no_model', error: result?.error || 'model_delivery_failed',
      });
      return 'waiting';
    }
    await ctx.clients.updateInstallation(installationId, { model_delivered: true, error: null });
    return 'bound';
  });
}

/**
 * Авторизации агентов «Максимума» из хранилища владельца: по одному каталогу на агента из
 * config.agentAuthAgents, доставка в HOME установки (общий для всех её ботов). Пустое хранилище —
 * no_auth и уведомление владельцу; пополнение через /v1/pools/auths подхватит заказ.
 */
export async function bindAgentAuth(ctx) {
  const installationId = String(ctx.installationId || '');
  const agents = (ctx.config?.agentAuthAgents || []).filter((agent) => Object.hasOwn(AGENT_AUTH, agent));
  if (!ctx.clients || !installationId || !ctx.agentAuth || !agents.length) return 'skip';
  return lockInstall(installationId, async () => {
    const rec = await ctx.clients.getInstallation(installationId);
    if (!rec || rec.tariff_id !== 'max' || rec.bot_installed !== true || !rec.host) return 'skip';
    const pending = [];
    for (const agent of agents) {
      const slot = await ctx.agentAuth.claim(agent, installationId, { host: rec.host, provider_server_id: rec.provider_server_id });
      if (!slot) {
        await ctx.clients.updateInstallation(installationId, { status: 'no_auth', error: 'agent_auth_empty:' + agent });
        await ctx.alertOwner?.('auth-empty:' + agent,
          'Хранилище авторизаций ' + agent + ' пусто: установка ' + installationId + ' ждёт. Добавь вход: node bin/agent-auth.mjs login --agent ' + agent).catch?.(() => {});
        return 'waiting';
      }
      if (!slot.delivered_at) pending.push(slot);
    }
    if (pending.length) {
      const deliver = ctx.deliverAgentAuth || ctx.worker?.deliverAgentAuth;
      if (typeof deliver !== 'function') return 'bound';
      const result = await deliver(installationId, pending).catch(() => ({ ok: false, error: 'agent_auth_delivery_failed' }));
      if (!result?.ok) {
        await ctx.clients.updateInstallation(installationId, { status: 'no_auth', error: result?.error || 'agent_auth_delivery_failed' });
        await ctx.alertOwner?.('auth-delivery:' + installationId,
          'Не удалось доставить авторизацию агента на сервер установки ' + installationId + ' (' + (result?.error || 'ошибка') + ').').catch?.(() => {});
        return 'waiting';
      }
      for (const agent of new Set(pending.map((slot) => slot.agent))) {
        const left = await ctx.agentAuth.available(agent).catch(() => 1);
        if (left === 0) {
          await ctx.alertOwner?.('auth-last:' + agent,
            'Выдан последний свободный вход ' + agent + ' из хранилища авторизаций. Следующий заказ «Максимума» встанет в no_auth.').catch?.(() => {});
        }
      }
    }
    return 'bound';
  });
}

export async function resumePaidInstall(ctx) {
  const installationId = String(ctx.installationId || '');
  const rec = await ctx.clients?.getInstallation(installationId);
  if (!rec || rec.origin !== 'site' || rec.bot_installed !== true) return view(rec);
  if (rec.tariff_id === 'max') {
    const bound = await bindMaxModel({ ...ctx, installationId });
    if (bound === 'waiting') return view(await ctx.clients.getInstallation(installationId));
    const authed = await bindAgentAuth({ ...ctx, installationId });
    if (authed === 'waiting') return view(await ctx.clients.getInstallation(installationId));
  }
  await settleReady({ ...ctx, installationId });
  await ctx.clients.updateInstallation(installationId, { status: 'ready', error: null });
  await dropSpentSecrets(ctx, installationId);
  return view(await ctx.clients.getInstallation(installationId));
}

// После ready ключ хостинга клиента больше не нужен: машина создана, дальше доступ по SSH-ключу Портала.
// Токен бота и ключ модели остаются: они нужны для переустановки и повторной доставки.
async function dropSpentSecrets(ctx, installationId) {
  if (!ctx.secrets) return;
  const saved = await ctx.secrets.read(installationId).catch(() => null);
  if (saved?.token) await ctx.secrets.write(installationId, { token: null, token_dropped_at: new Date().toISOString() });
}

/** Освобождает ресурсы пула, занятые заказом, после возврата денег. */
export async function releaseRefunded(ctx, installationId) {
  const id = String(installationId || '');
  if (!id) return { released: [] };
  const released = [];
  // Авторизации агентов уходят с сервера до того, как он освободится или останется без клиента.
  const pullAuth = ctx.pullAgentAuth || ctx.pools?.pullAgentAuth;
  if (typeof pullAuth === 'function') await pullAuth(id, { force: true }).catch(() => null);
  if (ctx.pools?.release) {
    for (const kind of ['servers', 'bots', 'models']) {
      const result = await ctx.pools.release(kind, id).catch(() => null);
      if (result?.released) released.push(kind);
    }
  }
  const rec = await ctx.clients?.getInstallation(id);
  if (rec) {
    await ctx.clients.updateInstallation(id, {
      status: 'refunded',
      error: null,
      ...(released.includes('servers') ? { pool_server_id: null } : {}),
      ...(released.includes('bots') ? { pool_bot_id: null } : {}),
      ...(released.includes('models') ? { pool_model_id: null } : {}),
    });
  }
  return { released };
}

/** Фоновый повтор: пустой пул, недоставленная модель, пустой пул ботов. Не ждёт sync из браузера. */
export async function retryWaiting(ctx) {
  if (!ctx.clients?.listInstallations) return [];
  const rows = await ctx.clients.listInstallations();
  const done = [];
  for (const rec of rows) {
    if (rec.origin !== 'site') continue;
    try {
      if (rec.status === 'no_server' && ctx.ledger) {
        const paid = [...await ctx.ledger.forInstallation(rec.id)].reverse()
          .find((item) => item.status === 'confirmed' && item.defer && !item.renewal);
        if (paid) done.push({ id: rec.id, view: await startPaidInstall({ ...ctx, row: paid }) });
      } else if ((rec.status === 'no_model' || rec.status === 'no_auth') && rec.bot_installed === true) {
        done.push({ id: rec.id, view: await resumePaidInstall({ ...ctx, installationId: rec.id, at: ctx.at || new Date() }) });
      } else if (rec.status === 'no_bot' && rec.tariff_id === 'max' && ctx.secrets) {
        done.push({ id: rec.id, view: await acceptBotToken({ ...ctx, installationId: rec.id, skip: true }) });
      }
    } catch { /* следующий проход повторит */ }
  }
  return done;
}
