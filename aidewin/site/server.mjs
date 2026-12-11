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
import { languages, loadCopy, renderHero, publicDir as landingPublicDir } from '../landing/site/render.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const voiceDir = path.join(root, '..', 'aide-voice');
const pages = {
  '/checkout': 'checkout.html',
  '/success': 'success.html',
  '/error': 'error.html',
  '/setup': 'setup.html',
};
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

function replaceElement(html, id, innerHtml) {
  const marker = `id="${id}"`;
  const at = html.indexOf(marker);
  if (at < 0) return html;
  const open = html.lastIndexOf('<', at);
  const tag = html.slice(open + 1).match(/^[a-z0-9]+/i)[0];
  const openEnd = html.indexOf('>', at);
  let depth = 1;
  let index = openEnd + 1;
  while (depth > 0) {
    const nextOpen = html.indexOf(`<${tag}`, index);
    const nextClose = html.indexOf(`</${tag}>`, index);
    if (nextClose < 0) return html;
    if (nextOpen !== -1 && nextOpen < nextClose) {
      depth += 1;
      index = nextOpen + tag.length + 1;
    } else {
      depth -= 1;
      if (depth === 0) return html.slice(0, openEnd + 1) + innerHtml + html.slice(nextClose);
      index = nextClose + tag.length + 3;
    }
  }
  return html;
}

function clientPlans(tariffs) {
  const plans = {};
  for (const plan of tariffs.plans) {
    const bots = plan.bots_max == null ? 'Без лимита ботов' : `До ${plan.bots_max} ботов`;
    plans[plan.id] = {
      name: plan.name,
      price: money(plan.price_month),
      summary: `${bots} · файлы до ${plan.file_max_mb} МБ`,
    };
  }
  return plans;
}

function priceSheet(tariffs) {
  const tone = { start: 'cx-secondary', full: '', max: 'cx-accent' };
  const kicker = { start: 'Самостоятельно', full: 'Больше ролей', max: 'Ведём мы' };
  return tariffs.plans.map((plan) => {
    const bots = plan.bots_max == null ? 'Без лимита ботов' : `До ${plan.bots_max} ботов`;
    const items = [`${bots} · файлы до ${plan.file_max_mb} МБ`, ...plan.includes];
    return `<article class="st-plan"><span class="cx-kicker">${escapeHtml(kicker[plan.id] || '')}</span><h3>${escapeHtml(plan.name)}</h3><div class="st-plan-price">${money(plan.price_month)} <span>/ ${escapeHtml(tariffs.period)}</span></div><ul>${items.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul><a class="cx-button ${tone[plan.id] || ''}" href="/checkout?plan=${plan.id}" data-plan="${plan.id}">Выбрать ${escapeHtml(plan.name)} →</a></article>`;
  }).join('');
}

function stories(scenarios) {
  return scenarios.items.map((item, index) => `<details${index === 0 ? ' open' : ''}><summary>${escapeHtml(item.audience)}</summary><p><b>${escapeHtml(item.title)}.</b> ${escapeHtml(item.pain)} ${escapeHtml(item.does)} ${escapeHtml(item.result)}</p></details>`).join('');
}

function hostBits(how) {
  const retired = [];
  const current = [];
  for (const item of how.hosting_allowed || []) {
    const name = escapeHtml(item.name);
    if (item.retired) retired.push(`<s>${name}</s>`);
    else current.push(name);
  }
  return { retired: retired.join(' '), current: current.join(' ') };
}

function stairs(how) {
  const host = hostBits(how);
  return how.steps_start_and_full.map((step, index) => {
    const extra = /хостинг/i.test(step.title) && (host.retired || host.current)
      ? ` Сейчас ${host.retired} ${host.current}.`.replace(/\s+/g, ' ')
      : '';
    return `<li><span>${String(index + 1).padStart(2, '0')}</span><b>${escapeHtml(step.title)}</b><p>${escapeHtml(step.text)}${extra}</p></li>`;
  }).join('');
}

function hostClient(how) {
  const host = hostBits(how);
  return {
    retired: host.retired,
    current: host.current,
    sharedHtml: `На «Старте» и «Полном» сервер ${host.retired} ${host.current} из разрешённых и доступ к модели обеспечиваете вы.`,
    maxHtml: `На «Максимуме» мы ведём сервер ${host.current}, доступ к модели, обновления и мониторинг. Бота можно создать за вас.`,
  };
}

function fillStory(html, copy) {
  if (!copy?.hero?.line1) return html;
  const em = copy.hero.em ? `<em>${escapeHtml(copy.hero.em)}</em>` : '';
  const breakBefore = copy.hero.break_before_em ? '<br>' : '';
  html = replaceElement(html, 'yaml-eyebrow', escapeHtml(copy.hero.eyebrow || ''));
  html = replaceElement(html, 'yaml-h1', `${escapeHtml(copy.hero.line1)}<br>${escapeHtml(copy.hero.line2 || '')}${breakBefore}${em}`);
  html = replaceElement(html, 'yaml-lead', escapeHtml(copy.hero.sub || ''));
  if (copy.hero.caption_lines) {
    html = replaceElement(html, 'yaml-caption', copy.hero.caption_lines.map((line) => escapeHtml(line)).join('<br>'));
  }
  return html;
}

function applySupport(html, site) {
  const url = site?.support?.url;
  const label = site?.support?.telegram;
  if (!url || !label) return html;
  return html
    .replaceAll('href="mailto:support@aide.win"', `href="${escapeHtml(url)}"`)
    .replaceAll('support@aide.win ↗', `${escapeHtml(label)} ↗`)
    .replaceAll('support@aide.win', escapeHtml(label));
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

function faq(copy) {
  return copy.faq.items.map((item) => `<details><summary>${escapeHtml(item.q)}</summary><p>${escapeHtml(item.a)}</p></details>`).join('');
}

function applyContent(html, content) {
  const { tariffs, scenarios, how, copy, bounds, business, businessCopy, site } = content;
  html = replaceElement(html, 'yaml-prices', priceSheet(tariffs));
  html = replaceElement(html, 'yaml-stories', stories(scenarios));
  html = replaceElement(html, 'yaml-stairs', stairs(how));
  html = replaceElement(html, 'yaml-faq', faq(copy));
  html = replaceElement(html, 'yaml-bounds', bounds.items.map((item) => escapeHtml(item)).join(' '));
  html = fillStory(html, html.includes('st-biz-hero') ? businessCopy : copy);
  const install = money(business.price_orientation.install_from_rub);
  const support = money(business.price_orientation.support_from_rub_month);
  return applySupport(html.replaceAll('100 000 ₽', install).replaceAll('20 000 ₽', support), site);
}

function devBanner(site) {
  const banner = site?.dev_banner;
  if (!banner || banner.enabled === false) return '';
  const text = banner.text || 'Сайт ещё в разработке и не является офертой.';
  return `<p class="dev-banner" role="status">${escapeHtml(text)}</p>`;
}

function landingDocument(bannerHtml, locale, tariffs) {
  const copy = loadCopy(locale, tariffs);
  let html = renderHero(copy);
  if (bannerHtml && locale !== 'ru') {
    bannerHtml = `<p class="dev-banner" role="status">${escapeHtml(copy.ui.banner)}</p>`;
  }
  if (bannerHtml) {
    const style = '<style>.dev-banner{width:100%;margin:0;padding:14px 24px;background:#20222a;color:#ffe14a;text-align:center;font:700 16px/1.45 sans-serif}</style>';
    html = html.replace('</head>', `${style}</head>`).replace('<body>', `<body>${bannerHtml}`);
  }
  const widget = readFileSync(path.join(voiceDir, 'widget.html'), 'utf8');
  return html.replace('</body>', () => `${widget}</body>`);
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

function shell(title, body, plans, bannerHtml = '') {
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title><link rel="icon" href="/service/assets/favicon.svg" type="image/svg+xml"><link rel="stylesheet" href="/service/style.css"><script>window.AIDE_PLANS=${JSON.stringify(plans)}</script><script src="/service/app.js" defer></script></head><body>${bannerHtml}<a class="cx-skip" href="#main">К содержимому</a><header class="st-wrap st-nav"><a class="st-logo" href="/">Aide<i>.</i></a><a href="/">Для себя</a><a href="/business">Для бизнеса</a><a class="st-nav-cta" href="/#pricing">Тарифы ↗</a></header><main id="main" class="st-wrap legal"><p class="draft">${body.banner}</p>${body.main}</main><div class="cookie" id="cookie" hidden><p>Сайт сохраняет cookie, чтобы запомнить, что вы закрыли это уведомление. <a href="/privacy">Политика</a> · <a href="/consent">Согласие</a></p><button type="button" id="cookie-ok">Понятно</button></div></body></html>`;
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
  const plans = clientPlans(content.tariffs);
  const host = hostClient(content.how);
  const boot = `<script>window.AIDE_PLANS=${JSON.stringify(plans)};window.AIDE_HOST=${JSON.stringify(host)};window.AIDE_SUPPORT=${JSON.stringify(content.site.support || {})};</script>`;
  const bannerHtml = devBanner(content.site);
  const landingPages = new Map(languages.map(locale => [locale, landingDocument(bannerHtml, locale, content.tariffs)]));
  const voiceUpstream = String(options.voiceUpstream || '').replace(/\/$/, '');
  const voiceProxyToken = options.voiceProxyToken || '';
  const files = Object.fromEntries(Object.values(pages).map((name) => [name, readFileSync(path.join(publicDir, 'pages', name), 'utf8')]));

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

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && pages[url.pathname]) {
        let html = files[pages[url.pathname]].replace(/{{price\.(start|full|max)}}/g, (_, id) => plans[id].price);
        html = html.replace('<script src="/service/app.js" defer></script>', `${boot}\n<script src="/service/app.js" defer></script>`);
        html = applyContent(html, content).replace('<body>', `<body>${bannerHtml}`);
        send(res, 200, html, 'text/html; charset=utf-8');
        return;
      }
      if (req.method === 'GET' && ['/offer', '/privacy', '/consent'].includes(url.pathname)) {
        const file = url.pathname.slice(1) + '.html';
        const titles = { offer: 'Оферта', privacy: 'Политика конфиденциальности', consent: 'Согласие' };
        const doc = readLegal(legalDir, file);
        doc.main = applyLegal(doc.main, content.legal, content.tariffs);
        send(res, 200, shell(titles[url.pathname.slice(1)], doc, plans, bannerHtml), 'text/html; charset=utf-8');
        return;
      }
      if (req.method === 'GET' && url.pathname === '/refund') {
        send(res, 200, shell('Возвраты', {
          banner: 'Это предварительная версия и юридической силы не имеет.',
          main: `<main class="doc"><h1>Возвраты</h1><p>${escapeHtml(content.tariffs.refund.summary)}</p><p>${escapeHtml(content.tariffs.refund.no_trial_reason)}</p><h2>Отмена подписки и возврат</h2><p>Чтобы остановить следующее списание, напишите до его даты. Оплаченный период сохраняется до конца. Отменить подписку или спросить про возврат можно здесь или в ${escapeHtml(content.site.support?.telegram || '@aide_assistantbot')}.</p><p><a href="${escapeHtml(content.site.support?.url || 'https://t.me/aide_assistantbot')}">${escapeHtml(content.site.support?.telegram || '@aide_assistantbot')}</a></p><form class="cx-form" id="refund-form"><label>Как к вам обращаться<input name="name" required autocomplete="name" maxlength="120" placeholder="Имя"></label><label>Контакт для ответа<input name="contact" required maxlength="200" placeholder="Почта или Telegram"></label><label>Что сделать<select name="topic" required><option value="">Выберите</option><option>Отменить подписку</option><option>Вернуть оплату</option></select></label><label>Комментарий<textarea name="note" maxlength="500" placeholder="Номер заявки, дата оплаты, что случилось"></textarea></label><button class="cx-button" type="submit">Отправить обращение</button></form><p class="cx-status" id="refund-status" role="status"></p><p><a href="/offer">Оферта</a></p></main>`,
        }, plans, bannerHtml), 'text/html; charset=utf-8');
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/orders') {
        const raw = await readBody(req, 8000);
        const body = JSON.parse(raw || '{}');
        if (JSON.stringify(body).match(/pan|cvv|card/i)) {
          send(res, 400, JSON.stringify({ message: 'Номер карты на сайт не принимается.' }), 'application/json; charset=utf-8');
          return;
        }
        const created = await crm('/api/site/orders', body);
        send(res, 201, JSON.stringify(created), 'application/json; charset=utf-8');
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
      if (req.method === 'GET' && url.pathname === '/business') {
        res.writeHead(302, { location: '/' });
        res.end();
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
      if (req.method === 'GET' && url.pathname.startsWith('/service/')) {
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
    contentDir: process.env.CONTENT_DIR || undefined,
    crmUrl: process.env.CRM_BASE_URL || '',
    crmToken: process.env.CRM_SITE_TOKEN || '',
    crmOrigin: process.env.CRM_ORIGIN || '',
    voiceUpstream: process.env.AIDE_VOICE_UPSTREAM || '',
    voiceProxyToken: process.env.AIDE_VOICE_PROXY_TOKEN || '',
  });
  const port = Number(process.env.PORT || 8080);
  const host = process.env.HOST || '0.0.0.0';
  server.listen(port, host);
}
