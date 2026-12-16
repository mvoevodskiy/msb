/** Сайт Aide. Главная — лендинг из aidewin/landing (renderHero).
 * Оплата, запуск, возврат и документы остаются здесь.
 * Заявка уходит в CRM сразу. После CONFIRMED CRM переводит статус в paid,
 * а Портал ставит tariff_activate. Карта сюда не принимается.
 * /__aide_voice/ уходит на AIDE_VOICE_UPSTREAM, если он задан.
 * Проверка: node --test test.mjs. */
import { createServer, request as httpRequest } from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { renderFlow, routes, setupDialogHtml } from './flow.mjs';
import { isPaymentReferenceParam, languages, loadCopy, renderHero, publicDir as landingPublicDir } from '../landing/site/render.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
// Код брони сервера из ссылки владельца (ref-link.mjs в Портале): ?ref= превращается в HttpOnly-cookie, из адреса уходит.
// Заказ берёт код из cookie на сервере: поле ref из браузера не принимается.
const REF_CODE = /^r-[a-z2-7]{26}$/;
const REF_COOKIE = 'aide_ref';

function cookieValue(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return '';
}
const voiceDir = path.join(root, '..', 'aide-voice');
const types = {
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff': 'font/woff',
  '.webp': 'image/webp',
  '.mp3': 'audio/mpeg',
};
const voiceFiles = {
  '/__aide_voice/widget.css': 'widget.css',
  '/__aide_voice/widget.js': 'widget.js',
  '/__aide_voice/voice-session.js': 'voice-session.js',
  '/__aide_voice/assets/avatar.webp': 'assets/avatar.webp',
};

function money(value) {
  return `${new Intl.NumberFormat('ru-RU').format(value)} ₽`;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
}

function loadYaml(contentDir, name) {
  return parse(readFileSync(path.join(contentDir, name), 'utf8'));
}

function clientPlans(tariffs) {
  const plans = {};
  for (const plan of tariffs.plans) {
    const bots = plan.bots_max == null ? 'Без лимита ботов' : `До ${plan.bots_max} ботов`;
    plans[plan.id] = {
      name: plan.name,
      price: money(plan.price_month),
      summary: plan.id === 'full' || plan.id === 'max'
        ? `Полный функционал без ограничений · файлы до ${plan.file_max_mb} МБ`
        : `${bots} · файлы до ${plan.file_max_mb} МБ`,
    };
  }
  return plans;
}

function applyLegal(html, legal, tariffs) {
  const map = {
    '[Наименование сервиса]': legal.service_name,
    '[ФИО]': tariffs.legal_entity,
    '[ИНН]': legal.inn,
    '[ОГРНИП]': legal.ogrnip,
    '[адрес]': legal.address,
    '[email]': legal.email,
    '[телефон]': legal.phone,
    '[ссылка на перечень тарифов]': legal.tariffs_url,
    '[ссылка]': legal.privacy_url,
    '[Наименование платёжной организации]': legal.payment_provider,
    '[наименование платёжной организации]': legal.payment_provider,
  };
  for (const [token, value] of Object.entries(map)) html = html.replaceAll(token, escapeHtml(value || ''));
  return html;
}

function devBanner(site) {
  const banner = site?.dev_banner;
  if (!banner || banner.enabled === false) return '';
  const text = banner.text || 'Сайт ещё в разработке и не является офертой.';
  return `<p class="dev-banner" role="status">${escapeHtml(text)}</p>`;
}

function landingDocument(bannerHtml, locale, copy, strings, hosts) {
  let html = renderHero(copy);
  if (bannerHtml && locale !== 'ru') {
    bannerHtml = `<p class="dev-banner" role="status">${escapeHtml(copy.ui.banner)}</p>`;
  }
  if (bannerHtml) {
    const style = '<style>.dev-banner{width:100%;margin:0;padding:14px 24px;background:#20222a;color:#ffe14a;text-align:center;font:700 16px/1.45 sans-serif}</style>';
    html = html.replace('</head>', `${style}</head>`).replace('<body>', `<body>${bannerHtml}`);
  }
  const widget = readFileSync(path.join(voiceDir, 'widget.html'), 'utf8');
  const t = Object.fromEntries(Object.entries(strings).map(([key, value]) => [key, value[locale] || value.ru]));
  const dialog = setupDialogHtml({
    t, hosts, doneHref: locale === 'ru' ? '/#hero-main' : `/?lang=${locale}#hero-main`, doneLabel: copy.nav.demo,
  });
  return html.replace('</body>', () => `${dialog}${widget}</body>`);
}

function isLandingAsset(pathname) {
  return /^\/[a-z0-9_-]+\.(css|js)$/.test(pathname)
    || /^\/assets\/[a-z0-9_-]+\.(svg|webp|mp3)$/.test(pathname);
}

function readUnder(dir, pathname) {
  const relative = String(pathname || '').replace(/^\/+/, '');
  if (!relative || relative.includes('\0')) return null;
  const base = path.resolve(dir);
  const file = path.resolve(base, relative);
  if (file !== base && !file.startsWith(base + path.sep)) return null;
  if (file.includes(`${path.sep}pages${path.sep}`)) return null;
  if (!existsSync(file) || !statSync(file).isFile()) return null;
  return file;
}

function proxyVoice(req, res, upstream, token) {
  const target = new URL(req.url, upstream.endsWith('/') ? upstream : `${upstream}/`);
  const headers = { ...req.headers, host: target.host };
  if (token) headers['x-aide-voice-proxy-token'] = token;
  const upstreamReq = httpRequest(target, { method: req.method, headers }, (upstreamRes) => {
    res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
    upstreamRes.pipe(res);
  });
  upstreamReq.on('error', () => {
    if (res.headersSent) return;
    res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Голосовой модуль недоступен.' }));
  });
  req.pipe(upstreamReq);
}

function readLegal(legalDir, name) {
  const raw = readFileSync(path.join(legalDir, name), 'utf8');
  const banner = (raw.match(/<header class="draft">([^<]*)<\/header>/) || [])[1] || '';
  const main = (raw.match(/<main[\s\S]*<\/main>/) || ['<main></main>'])[0];
  return { banner: escapeHtml(banner), main };
}

export function createSite(options = {}) {
  const bundled = path.join(root, 'content', 'tariffs.yaml');
  const contentDir = options.contentDir || (existsSync(bundled) ? path.join(root, 'content') : path.join(root, '..', 'content'));
  const legalDir = options.legalDir || path.join(root, 'legal');
  const publicDir = options.publicDir || path.join(root, 'public');
  const crmUrl = (options.crmUrl || '').replace(/\/$/, '');
  const crmToken = options.crmToken || '';
  const crmOrigin = options.crmOrigin || '';
  const content = {
    tariffs: loadYaml(contentDir, 'tariffs.yaml'),
    scenarios: loadYaml(contentDir, 'scenarios.yaml'),
    how: loadYaml(contentDir, 'how-it-works.yaml'),
    copy: loadYaml(contentDir, 'copy-personal.yaml'),
    businessCopy: loadYaml(contentDir, 'copy-business.yaml'),
    bounds: loadYaml(contentDir, 'boundaries.yaml'),
    business: loadYaml(contentDir, 'business.yaml'),
    site: loadYaml(contentDir, 'site.yaml'),
    legal: loadYaml(contentDir, 'legal.yaml'),
  };
  if (options.preview) {
    for (const currency of ['USD','EUR']) {
      const demo = {enabled:true, reference_param:'order_ref'};
      content.tariffs.plans.forEach(({id},index) => {
        demo[id] = {amount:index + 1, checkout_url:'https://example.invalid/' + currency + '/' + id};
      });
      content.tariffs.alternative_payments ||= {};
      content.tariffs.alternative_payments[currency] = demo;
    }
  }
  const hosts = (content.how.hosting_allowed || []).filter(h => !h.retired).map(h => h.name).join(', ');
  const plans = clientPlans(content.tariffs);
  const strings = loadYaml(path.join(root,'legal'), 'flow.yaml');
  const copies = new Map(languages.map(locale => [locale,loadCopy(locale,content.tariffs)]));
  const translations = new Map();
  function translatedLegal(locale) {
    if (!translations.has(locale)) translations.set(locale, loadYaml(path.join(root,'legal'), locale + '.yaml'));
    return translations.get(locale);
  }
  const bannerHtml = devBanner(content.site);
  const landingPages = new Map(languages.map(locale => [locale, landingDocument(bannerHtml, locale, copies.get(locale), strings, hosts)]));
  const voiceUpstream = String(options.voiceUpstream || '').replace(/\/$/, '');
  const voiceProxyToken = options.voiceProxyToken || '';
  const secureCookie = options.secureCookie !== false;
  const refMaxAge = Number(options.refMaxAge) > 0 ? Math.floor(Number(options.refMaxAge)) : 86400;

  async function crm(pathname, body) {
    if (!crmUrl || !crmToken) {
      const error = new Error('Приём заявок не настроен.');
      error.status = 503;
      throw error;
    }
    const response = await fetch(`${crmUrl}${pathname}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${crmToken}`,
        'content-type': 'application/json',
        origin: crmOrigin || crmUrl,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(payload.error || 'CRM не приняла заявку.');
      error.status = response.status;
      throw error;
    }
    return payload;
  }

  function send(res, status, body, type) {
    res.writeHead(status, { 'content-type': type, 'cache-control': 'no-cache' });
    res.end(body);
  }

  // Предел заявок с одного адреса: по умолчанию 20 за 10 минут. options.orderLimit = false выключает.
  const orderLimit = options.orderLimit === false ? null : { max: 20, windowMs: 10 * 60 * 1000, ...(options.orderLimit || {}) };
  const orderHits = new Map();
  function orderLimited(req) {
    if (!orderLimit) return false;
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    const ip = forwarded || req.socket.remoteAddress || 'unknown';
    const at = Date.now();
    const hit = orderHits.get(ip) || { count: 0, until: at + orderLimit.windowMs };
    if (hit.until < at) { hit.count = 0; hit.until = at + orderLimit.windowMs; }
    hit.count += 1;
    orderHits.set(ip, hit);
    if (orderHits.size > 10000) orderHits.delete(orderHits.keys().next().value);
    return hit.count > orderLimit.max;
  }
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const page = url.pathname.slice(1);
      if ((req.method === 'GET' || req.method === 'HEAD') && url.searchParams.has('ref') && (url.pathname === '/' || routes.includes(page))) {
        const code = String(url.searchParams.get('ref') || '').trim().toLowerCase();
        const rest = new URLSearchParams(url.searchParams);
        rest.delete('ref');
        const headers = { location: url.pathname + (rest.size ? '?' + rest : ''), 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };
        // Чужой или битый код молча отбрасывается: по ответу нельзя узнать, существует ли код.
        if (REF_CODE.test(code)) {
          headers['set-cookie'] = REF_COOKIE + '=' + code + '; Max-Age=' + refMaxAge + '; Path=/; HttpOnly; SameSite=Lax' + (secureCookie ? '; Secure' : '');
        }
        res.writeHead(302, headers);
        res.end();
        return;
      }
      // Ссылка-приглашение для оплаты вне сайта: токен гасится при открытии, дальше человек работает по номеру установки.
      const invite = url.pathname.match(/^\/invite(?:\/([^/]*))?$/);
      if (req.method === 'GET' && invite) {
        const copy = copies.get(url.searchParams.get('lang')) || copies.get('ru');
        const token = invite[1] || '';
        let opened = null;
        if (/^[A-Za-z0-9_-]{43}$/.test(token) && !orderLimited(req)) {
          try { opened = await crm('/api/site/invites/open', { token }); } catch { opened = null; }
        }
        if (opened && /^site_[a-f0-9]{16}$/.test(opened.installationId || '') && /^(start|full|max)$/.test(opened.tariffId || '')) {
          const next = new URLSearchParams({ plan: opened.tariffId, lang: copy.locale, id: opened.installationId });
          res.writeHead(302, { location: '/install?' + next, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
          res.end();
          return;
        }
        const html = renderFlow({ url: new URL('/invite', 'http://127.0.0.1'), copy, strings, document: '', hosts, support: content.site.support,
          banner: !!bannerHtml, preview: false });
        res.writeHead(404, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
        res.end(html);
        return;
      }
      if (req.method === 'GET' && page === 'setup') {
        const next = new URLSearchParams({ setup: '1' });
        const lang = url.searchParams.get('lang');
        if (copies.has(lang)) next.set('lang', lang);
        res.writeHead(302, { location: '/?' + next });
        res.end();
        return;
      }
      if (req.method === 'GET' && routes.includes(page)) {
        const copy = copies.get(url.searchParams.get('lang')) || copies.get('ru');
        let document = '';
        if (['offer','privacy','consent'].includes(page)) {
          const raw = copy.locale === 'ru'
            ? readLegal(legalDir, page + '.html').main.replace(/<\/?main[^>]*>|<nav[\s\S]*?<\/nav>/g, '')
            : translatedLegal(copy.locale)[page];
          document = applyLegal(raw, content.legal, content.tariffs);
        }
        const html = renderFlow({url, copy, strings, document, hosts, support:content.site.support,
          banner:!!bannerHtml, preview:options.preview === true});
        send(res, 200, html, 'text/html; charset=utf-8');
        return;
      }
      if (options.preview && req.method === 'POST' && url.pathname.startsWith('/api/orders')) {
        send(res, 403, '{}', 'application/json');
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/orders') {
        if (orderLimited(req)) {
          res.setHeader('Retry-After', '600');
          send(res, 429, JSON.stringify({ message: 'Слишком много заявок. Попробуйте позже.' }), 'application/json; charset=utf-8');
          return;
        }
        // «Для бизнеса»: описание до 4000 символов кириллицей — до ~8 КБ, поэтому предел тела 32 КБ.
        const raw = await readBody(req, 32000);
        let body = JSON.parse(raw || '{}');
        if (hasCardField(body)) {
          send(res, 400, JSON.stringify({ message: 'Номер карты на сайт не принимается.' }), 'application/json; charset=utf-8');
          return;
        }
        // Код брони только из cookie: то, что прислал браузер в теле, отбрасывается.
        const refCookie = cookieValue(req, REF_COOKIE).toLowerCase();
        delete body.ref;
        if (REF_CODE.test(refCookie)) body.ref = refCookie;
        let created;
        // Прежний тариф «Старт» с сайта больше не продаётся.
        if (body.kind === 'payment' && body.tariffId === 'start') {
          send(res, 400, JSON.stringify({ message: 'Этот тариф больше не продаётся. Выберите тариф на странице тарифов.' }), 'application/json; charset=utf-8');
          return;
        }
        // «Для бизнеса»: имя, контакт и описание текущей ситуации и задач обязательны.
        if (body.kind === 'business') {
          const text = v => typeof v === 'string' ? v.trim() : '';
          const description = text(body.note);
          if (!text(body.name) || text(body.name).length > 120 || !text(body.contact) || text(body.contact).length > 200 ||
              !description || description.length > 4000 || body.offerAccepted !== true || body.privacyAccepted !== true) {
            send(res, 400, JSON.stringify({ message: 'Укажите имя, контакт и описание текущей ситуации и задач.' }), 'application/json; charset=utf-8');
            return;
          }
          body = { kind: 'business', name: text(body.name), contact: text(body.contact), note: description,
            offerAccepted: true, privacyAccepted: true, ...(body.ref ? { ref: body.ref } : {}) };
        }
        if (body.kind === 'payment' && body.currency && body.currency !== 'RUB') {
          const {currency,tariffId,name,offerAccepted,privacyAccepted} = body;
          const config = content.tariffs.alternative_payments?.[currency];
          const rate = config?.[tariffId];
          const ref = config?.reference_param;
          const email = typeof body.email === 'string' ? body.email.trim() : '';
          const contact = typeof body.contact === 'string' ? body.contact.trim() : '';
          const mail = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ? email : contact;
          const telegram = typeof body.telegram === 'string' ? body.telegram.trim() : '';
          if (typeof currency !== 'string' || config?.enabled !== true ||
              !content.tariffs.plans.some(p => p.id === tariffId) ||
              !isPaymentReferenceParam(ref) ||
              body.subscriptionAccepted || typeof name !== 'string' || !name.trim() ||
              !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(mail) || telegram.length > 200 ||
              offerAccepted !== true || privacyAccepted !== true) {
            send(res,400,'{}','application/json');
            return;
          }
          const target = new URL(rate.checkout_url);
          created = await crm('/api/site/external-orders', {
            name,email:mail,contact:mail,telegram,offerAccepted,privacyAccepted,tariffId,currency,amount:rate.amount,
            ...(body.ref ? {ref:body.ref} : {}),
          });
          if (!/^site_[a-f0-9]{16}$/.test(created.installationId)) throw Error('Invalid order reference');
          target.searchParams.set(ref,created.installationId);
          created.paymentUrl = target.href;
        } else {
          created = await crm('/api/site/orders', body);
          // payments.live в site.yaml и TBANK_SANDBOX Портала должны совпадать: CRM сообщает режим банка.
          const live = content.site?.payments?.live === true;
          if ((live && created.bank === 'sandbox') || (!live && created.bank === 'live')) {
            console.error('payments mode mismatch: site live=' + live + ', portal bank=' + created.bank);
            send(res, 503, JSON.stringify({ message: 'Оплата временно недоступна.', installationId: created.installationId }), 'application/json; charset=utf-8');
            return;
          }
        }
        send(res, 201, JSON.stringify(created), 'application/json; charset=utf-8');
        return;
      }
      const hostOffer = url.pathname.match(/^\/api\/orders\/([A-Za-z0-9_]+)\/host-offer$/);
      if (req.method === 'POST' && hostOffer) {
        const result = await crm(`/api/site/orders/${hostOffer[1]}/host-offer`, {});
        send(res, 200, JSON.stringify({ publicKey: result.publicKey || '', command: result.command || '' }), 'application/json; charset=utf-8');
        return;
      }
      const hostAddress = url.pathname.match(/^\/api\/orders\/([A-Za-z0-9_]+)\/host-address$/);
      if (req.method === 'POST' && hostAddress) {
        const raw = await readBody(req, 8000);
        const body = JSON.parse(raw || '{}');
        if (hasCardField(body) || typeof body.host !== 'string') {
          send(res, 400, '{}', 'application/json');
          return;
        }
        const result = await crm(`/api/site/orders/${hostAddress[1]}/host-address`, { host: body.host, sshUser: body.sshUser || 'root' });
        send(res, 200, JSON.stringify(result), 'application/json; charset=utf-8');
        return;
      }
      const botToken = url.pathname.match(/^\/api\/orders\/([A-Za-z0-9_]+)\/bot-token$/);
      if (req.method === 'POST' && botToken) {
        const raw = await readBody(req, 8000);
        const body = JSON.parse(raw || '{}');
        if (hasCardField(body) || (body.skip !== true && typeof body.token !== 'string')) {
          send(res, 400, '{}', 'application/json');
          return;
        }
        const result = await crm(`/api/site/orders/${botToken[1]}/bot-token`, body.skip === true ? { skip: true } : { token: body.token.trim() });
        send(res, 200, JSON.stringify(result), 'application/json; charset=utf-8');
        return;
      }
      const hostToken = url.pathname.match(/^\/api\/orders\/([A-Za-z0-9_]+)\/host-token$/);
      if (req.method === 'POST' && hostToken) {
        const raw = await readBody(req, 8000);
        const body = JSON.parse(raw || '{}');
        if (hasCardField(body) || typeof body.token !== 'string' || !body.token.trim()) {
          send(res, 400, '{}', 'application/json');
          return;
        }
        const result = await crm(`/api/site/orders/${hostToken[1]}/host-token`, { token: body.token.trim() });
        send(res, 200, JSON.stringify(result), 'application/json; charset=utf-8');
        return;
      }
      const contact = url.pathname.match(/^\/api\/orders\/([A-Za-z0-9_]+)\/contact$/);
      if (req.method === 'POST' && contact) {
        const raw = await readBody(req, 8000);
        const body = JSON.parse(raw || '{}');
        if (hasCardField(body)) {
          send(res, 400, '{}', 'application/json');
          return;
        }
        const result = await crm('/api/site/orders/' + contact[1] + '/contact', {
          name: body.name, email: body.email, telegram: body.telegram, offerAccepted: body.offerAccepted, privacyAccepted: body.privacyAccepted,
        });
        send(res, 200, JSON.stringify(result), 'application/json; charset=utf-8');
        return;
      }
      const sync = url.pathname.match(/^\/api\/orders\/([A-Za-z0-9_]+)\/sync$/);
      if (req.method === 'POST' && sync) {
        const result = await crm(`/api/site/orders/${sync[1]}/sync`);
        send(res, 200, JSON.stringify(result), 'application/json; charset=utf-8');
        return;
      }
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        const locale = url.searchParams.get('lang');
        send(res, 200, landingPages.get(locale) ?? landingPages.get('ru'), 'text/html; charset=utf-8');
        return;
      }
      // «Для бизнеса»: заявка с описанием текущей ситуации и задач, уходит в CRM как kind=business.
      if (req.method === 'GET' && url.pathname === '/business') {
        const copy = copies.get(url.searchParams.get('lang')) || copies.get('ru');
        const html = renderFlow({ url: new URL('/business' + url.search, 'http://127.0.0.1'), copy, strings, document: '', hosts, support: content.site.support,
          banner: !!bannerHtml, preview: options.preview === true });
        send(res, 200, html, 'text/html; charset=utf-8');
        return;
      }
      if (url.pathname.startsWith('/__aide_voice/')) {
        if (voiceUpstream) {
          proxyVoice(req, res, voiceUpstream, voiceProxyToken);
          return;
        }
        if (req.method === 'GET' && url.pathname === '/__aide_voice/status') {
          send(res, 200, JSON.stringify({ voice: false, fixture: false }), 'application/json; charset=utf-8');
          return;
        }
        if (req.method === 'GET' && voiceFiles[url.pathname]) {
          const file = readUnder(voiceDir, voiceFiles[url.pathname]);
          if (file) {
            send(res, 200, readFileSync(file), types[path.extname(file)] || 'application/octet-stream');
            return;
          }
        }
        const missing = req.method === 'POST' ? 503 : 404;
        const message = req.method === 'POST' ? 'Голосовой модуль не запущен.' : 'Маршрут не найден.';
        send(res, missing, JSON.stringify({ error: message }), 'application/json; charset=utf-8');
        return;
      }
      if (req.method === 'GET' && isLandingAsset(url.pathname)) {
        const file = readUnder(landingPublicDir, url.pathname);
        if (file) {
          send(res, 200, readFileSync(file), types[path.extname(file)] || 'application/octet-stream');
          return;
        }
      }
      if (req.method === 'GET' && url.pathname.startsWith('/service/') && !url.pathname.startsWith('/service/pages/')) {
        const file = readUnder(publicDir, url.pathname.slice('/service'.length));
        if (file) {
          send(res, 200, readFileSync(file), types[path.extname(file)] || 'application/octet-stream');
          return;
        }
      }
      send(res, 404, 'Не найдено', 'text/plain; charset=utf-8');
    } catch (error) {
      const status = error instanceof SyntaxError ? 400 : (error.status || 500);
      send(res, status, JSON.stringify({ message: status === 500 ? 'Не удалось обработать запрос.' : error.message }), 'application/json; charset=utf-8');
    }
  });

  return { server, plans, content };
}

const CARD_SEGMENTS = new Set(['card', 'cards', 'pan', 'cvv', 'cvc', 'cvv2', 'cvc2', 'cardnumber', 'cardholder']);

// Поле карты по границам сегментов ключа: card, pan, cvv, cvc, card_number, cardNumber.
// Обычные ключи вроде company или expand не задевает.
function isCardKey(key) {
  const raw = String(key || '');
  if (/номер[\s_-]*карт|^карт[аы]?$/i.test(raw)) return true;
  const parts = raw.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return parts.some((part) => CARD_SEGMENTS.has(part)) || CARD_SEGMENTS.has(parts.join(''));
}

function hasCardField(body) {
  const pending = [body];
  while (pending.length) {
    const value = pending.pop();
    if (value === null || typeof value !== 'object') continue;
    for (const [key, child] of Object.entries(value)) {
      if (isCardKey(key)) return true;
      pending.push(child);
    }
  }
  return false;
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('Слишком большой запрос.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { server } = createSite({
    preview: process.env.AIDE_PREVIEW === '1' && process.env.HOST === '127.0.0.1',
    contentDir: process.env.CONTENT_DIR || undefined,
    crmUrl: process.env.CRM_BASE_URL || '',
    crmToken: process.env.CRM_SITE_TOKEN || '',
    crmOrigin: process.env.CRM_ORIGIN || '',
    secureCookie: process.env.SITE_INSECURE_COOKIE !== '1',
    refMaxAge: process.env.AIDE_REF_MAX_AGE || undefined,
    voiceUpstream: process.env.AIDE_VOICE_UPSTREAM || '',
    voiceProxyToken: process.env.AIDE_VOICE_PROXY_TOKEN || '',
  });
  const port = Number(process.env.PORT || 8080);
  const host = process.env.HOST || '0.0.0.0';
  server.listen(port, host);
}
