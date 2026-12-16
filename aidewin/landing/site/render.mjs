/** Hero renderer: YAML -> fillStory/ID substitution -> HTML + browser boot.
 * Adapted from mvoevodskiy/msb@0bc39f4d1bb4a8987b9e7cc4850858d9d48c0c57,
 * aidewin/site/server.mjs (loadYaml, replaceElement, fillStory).
 * Called by server.mjs and export.mjs. The browser state is owned by public/app.js.
 */
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

export const siteDir = path.dirname(fileURLToPath(import.meta.url));
export const publicDir = path.join(siteDir, 'public');
export const contentDir = path.join(siteDir, '..', 'content');

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
}

export function loadYaml(directory = contentDir, name = 'copy-personal.yaml') {
  return parse(readFileSync(path.join(directory, name), 'utf8'));
}

const languageNames = loadYaml(contentDir, 'languages.yaml');
export const languages = Object.keys(languageNames);

export function isPaymentReferenceParam(value) {
  return typeof value === 'string' && /^[a-zA-Z][a-zA-Z0-9_-]*$/.test(value);
}

function paymentOptions(locale, plans, tariffs) {
  if (tariffs.currency !== 'RUB') throw new Error('The built-in checkout requires RUB');
  const options = {RUB: {}};
  for (const {id, url, price_label: priceLabel} of plans) {
    // Тариф без цены («Для бизнеса»): на карточке price_label, оплата не открывается.
    if (priceLabel) {
      options.RUB[id] = {price: priceLabel, url, request: true};
      continue;
    }
    const amount = tariffs.plans.find(plan => plan.id === id)?.price_month;
    if (!Number.isFinite(amount) || amount <= 0) throw new Error('Invalid RUB price: ' + id);
    options.RUB[id] = {price: new Intl.NumberFormat('ru-RU').format(amount) + ' ₽', url};
  }
  for (const [currency, settings] of Object.entries(tariffs.alternative_payments || {})) {
    if (settings.enabled !== true) continue;
    if (currency === 'RUB' || !Intl.supportedValuesOf('currency').includes(currency)) {
      throw new Error('Invalid alternative currency: ' + currency);
    }
    const format = new Intl.NumberFormat(locale, {style: 'currency', currency});
    options[currency] = {};
    for (const {id, url: planUrl, price_label: priceLabel} of plans) {
      if (priceLabel) {
        options[currency] ||= {};
        options[currency][id] = {price: priceLabel, url: planUrl, request: true};
        continue;
      }
      const {amount, checkout_url: url} = settings[id] || {};
      if (!Number.isFinite(amount) || amount <= 0 ||
          Number(amount.toFixed(format.resolvedOptions().maximumFractionDigits)) !== amount ||
          !URL.canParse(url) || new URL(url).protocol !== 'https:') {
        throw new Error('Invalid amount or HTTPS checkout URL: ' + currency + '/' + id);
      }
      options[currency][id] = {price: format.format(amount), url};
    }
    if (!isPaymentReferenceParam(settings.reference_param)) throw new Error(currency + ': invalid reference_param');
  }
  return options;
}

export function loadCopy(locale = 'ru', tariffs = loadYaml(path.resolve(contentDir, '../../content'), 'tariffs.yaml')) {
  if (!languages.includes(locale)) throw new Error('Unknown landing locale');
  const copy = {
    locale,
    ...loadYaml(),
    team: loadYaml(contentDir, 'team.yaml'),
    onboarding: loadYaml(contentDir, 'onboarding.yaml'),
    why: loadYaml(contentDir, 'why.yaml'),
    pricing: loadYaml(contentDir, 'pricing.yaml'),
    faq: loadYaml(contentDir, 'faq.yaml'),
    ui: loadYaml(contentDir, 'ui.yaml'),
  };
  const options = paymentOptions(locale, copy.pricing.plans, tariffs);
  const preferred = tariffs.currency_by_locale?.[locale];
  const currency = Object.hasOwn(options, preferred) ? preferred : tariffs.currency;
  const translations = locale === 'ru' ? null : loadYaml(path.join(contentDir, 'locales'), locale + '.yaml');
  // Apply text overrides only. Timings, assets, prices and routes stay shared.
  function translate(object, prefix = '') {
    for (const [name, value] of Object.entries(object)) {
      const key = prefix + name;
      if (value && typeof value === 'object') translate(value, key + '.');
      else if (typeof value === 'string' && /[А-Яа-яЁё]/.test(value)) {
        if (typeof translations[key] !== 'string' || !translations[key].trim()) {
          throw new Error('Missing translation: ' + locale + '/' + key);
        }
        object[name] = translations[key];
      }
    }
  }
  if (translations) translate(copy);
  if (locale !== 'ru') {
    const localizedAudio = loadYaml(contentDir, 'voice-locales.json')[locale];
    const recordings = [
      ...copy.demo.scenarios.filter(scenario => scenario.voiceAudio),
      ...copy.onboarding.turns.flatMap(turn => turn.recording ? [turn.recording] : []),
    ];
    for (const recording of recordings) {
      const audio = localizedAudio?.[recording.voiceAudio];
      if (!audio) throw new Error('Missing voice recording: ' + locale + '/' + recording.voiceAudio);
      Object.assign(recording, audio);
      const seconds = Math.floor(audio.durationMs / 1000);
      recording.voiceDuration = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
    }
  }
  // price_label переводится вместе с текстами, поэтому подпись «по запросу» берётся после перевода.
  for (const plan of copy.pricing.plans) {
    if (!plan.price_label) continue;
    for (const rates of Object.values(options)) {
      if (rates[plan.id]?.request) rates[plan.id].price = plan.price_label;
    }
  }
  Object.assign(copy.pricing, {options, currency});
  return copy;
}

function fillLabels(html, copy) {
  return html.replace(/{{([a-zA-Z0-9_.-]+)}}/g, (_, key) => {
    const value = key.split('.').reduce((item, part) => item?.[part], copy);
    if (typeof value !== 'string') throw new Error('Missing label: ' + key);
    return escapeHtml(value);
  });
}

export function languagePicker(copy, href) {
  const links = languages.map(code =>
    `<a lang="${code}" hreflang="${code}" href="${escapeHtml(href(code))}"${copy.locale === code ? ' aria-current="page"' : ''}>${escapeHtml(languageNames[code])}</a>`
  );
  return `<details class="language-picker">
    <summary aria-label="${escapeHtml(copy.ui.language)}, ${escapeHtml(languageNames[copy.locale])}">
      <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">
        <circle cx="12" cy="12" r="9.5"/><ellipse cx="12" cy="12" rx="4.3" ry="9.5"/><path d="M2.5 12h19"/>
      </svg>
      ${copy.locale.toUpperCase()}
      <span class="language-chevron" aria-hidden="true"></span>
    </summary>
    <div class="language-list">${links.join('')}</div>
  </details>`;
}

export function replaceElement(html, id, innerHtml) {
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

export function fillStory(html, copy) {
  if (!copy?.hero?.line1) return html;
  const em = copy.hero.em ? `<em>${escapeHtml(copy.hero.em)}</em>` : '';
  const breakBefore = copy.hero.break_before_em ? '<br>' : '';
  html = replaceElement(html, 'yaml-eyebrow', escapeHtml(copy.hero.eyebrow || ''));
  const lines = [copy.hero.line1, copy.hero.line2, copy.hero.line3].filter(Boolean);
  const heading = lines.map(escapeHtml).join('<br>');
  html = replaceElement(html, 'yaml-h1', heading + breakBefore + em);
  html = replaceElement(html, 'yaml-lead', escapeHtml(copy.hero.sub || ''));
  if (copy.hero.eyebrow) html = html.replace(/(id="yaml-eyebrow"[^>]*?) hidden(?=>)/, '$1');
  return html;
}

function renderPricing(copy, locale) {
  let html = readFileSync(path.join(publicDir, 'pages', 'pricing.html'), 'utf8');
  for (const key of ['eyebrow', 'heading', 'lead']) {
    html = replaceElement(html, `pricing-${key}`, escapeHtml(copy[key]));
  }
  // Only checkout can send customers to a hosted payment page.
  const checkout = code => Object.fromEntries(copy.plans.map(({id, url}) => {
    const suffix = locale === 'ru' && code === 'RUB' ? '' : '&lang=' + locale + '&currency=' + code;
    const rate = copy.options[code][id];
    return [id, {price: rate.price, url: rate.request ? url : url + suffix}];
  }));
  const rates = checkout(copy.currency);
  if (copy.currency !== 'RUB') html = html.replace('{{ui.paymentMethods}}', '{{ui.externalPayment}}');
  const codes = Object.keys(copy.options);
  const buttons = codes.map(code => `<button type="button" aria-pressed="${code === copy.currency}" data-currency="${code}" data-rates="${escapeHtml(JSON.stringify(checkout(code)))}">${code}</button>`);
  html = html.replace('<!--CURRENCIES-->', () => codes.length > 1
    ? `<div class="payment-currencies" role="group" aria-label="{{ui.currency}}">${buttons.join('')}</div>` : '');
  const plans = copy.plans.map(plan => {
    const features = plan.features.map(feature => `<li>${escapeHtml(feature)}</li>`).join('');
    const highlighted = plan.id === 'max' ? ' is-highlighted' : '';
    const request = Boolean(plan.price_label);
    const priceLine = request
      ? `<p class="pricing-price"><strong>${escapeHtml(rates[plan.id].price)}</strong></p>`
      : `<p class="pricing-price"><strong>${escapeHtml(rates[plan.id].price)}</strong> / {{ui.month}}</p>`;
    return `<article data-tier="${escapeHtml(plan.id)}" class="pricing-card${highlighted}${request ? ' is-request' : ''}">
      <h3>${escapeHtml(plan.name)}</h3>
      <p class="pricing-fit">${escapeHtml(plan.fit)}</p>
      ${priceLine}
      <ul class="pricing-features">${features}</ul>
      <a class="primary-button" href="${escapeHtml(rates[plan.id].url)}"><span data-icon="${escapeHtml(plan.icon)}" aria-hidden="true"></span>${escapeHtml(plan.action)}</a>
    </article>`;
  });
  return replaceElement(html, 'pricing-plans', plans.join(''));
}

function renderFaq(groups) {
  const html = readFileSync(path.join(publicDir, 'pages', 'faq.html'), 'utf8');
  const renderItem = ({question, answer, link}) => {
    const action = link ? `<a class="landing-text-link" href="${escapeHtml(link.url)}">${escapeHtml(link.label)}</a>` : '';
    return `<details class="faq-item">
      <summary>${escapeHtml(question)}<span class="faq-indicator" aria-hidden="true"></span></summary>
      <div class="faq-answer"><p>${escapeHtml(answer)}</p>${action}</div>
    </details>`;
  };
  const topics = groups.map(group => `<div class="faq-group">
    <h3>${escapeHtml(group.heading)}</h3>
    ${group.items.map(renderItem).join('')}
  </div>`);
  return replaceElement(html, 'faq-list', topics.join(''));
}

function soundControl(inHeader) {
  const placement = inHeader ? ' id="demo-sound"' : '';
  return `<button class="sound-toggle${inHeader ? '' : ' sound-toggle-inline'}"${placement} data-sound-toggle type="button" aria-label="{{ui.sound}}" aria-pressed="false" title="{{ui.enable}}">
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 5 6 9H3v6h3l5 4V5Z"/><path class="sound-on" d="M15 9a4 4 0 0 1 0 6m3-9a8 8 0 0 1 0 12"/><path class="sound-off" d="m16 10 5 5m0-5-5 5"/></svg>
  </button>`;
}

export function renderHero(copy = loadCopy(), template = readFileSync(path.join(publicDir, 'pages', 'index.html'), 'utf8'), href = code => '?lang=' + code) {
  const page = template
    .replace('<!--AIDE_TEAM_SECTION-->', () => readFileSync(path.join(publicDir, 'pages', 'team.html'), 'utf8'))
    .replace('<!--AIDE_ONBOARDING_SECTION-->', () => readFileSync(path.join(publicDir, 'pages', 'onboarding.html'), 'utf8'))
    .replace('<!--AIDE_WHY_SECTION-->', () => readFileSync(path.join(publicDir, 'pages', 'why.html'), 'utf8'))
    .replace('<!--AIDE_PRICING_SECTION-->', () => renderPricing(copy.pricing, copy.locale))
    .replace('<!--AIDE_FAQ_SECTION-->', () => renderFaq(copy.faq))
    .replace('<!--AIDE_FOOTER-->', () => readFileSync(path.join(publicDir, 'pages', 'footer.html'), 'utf8'))
    .replace('<!--AIDE_LANGUAGE-->', () => languagePicker(copy, href))
    .replace('<!--AIDE_SOUND_HEADER-->', () => soundControl(true))
    .replaceAll('<!--AIDE_SOUND_INLINE-->', () => soundControl(false));
  let html = fillStory(fillLabels(page, copy), copy);
  if (copy.locale !== 'ru') {
    html = html.replace(/href="\/(setup|refund|offer|privacy|consent)"/g, (_, route) =>
      'href="/' + route + '?lang=' + copy.locale + '"');
  }
  const initialRole = copy.team?.roles.find(role => role.id === copy.team.initialRole);
  const labels = {
    'yaml-brand': copy.hero.brand,
    'yaml-demo-cta': copy.hero.cta_demo,
    'yaml-nav-demo': copy.nav.demo,
    'yaml-nav-revision': copy.nav.revision,
    'yaml-nav-team': copy.nav.team,
    'yaml-nav-onboarding': copy.nav.onboarding,
    'yaml-nav-pricing': copy.nav.pricing,
    'yaml-access-label': copy.nav.access,
    'team-eyebrow': copy.team?.eyebrow,
    'team-heading': copy.team?.heading,
    'team-lead': copy.team?.lead,
    'team-memory-rule': copy.team?.preference.text,
    'onboarding-providers-heading': copy.onboarding?.providersHeading,
    'onboarding-invitation-eyebrow': copy.onboarding?.invitationEyebrow,
    'onboarding-pricing-action': copy.onboarding?.pricingAction,
    'onboarding-open-site-label': copy.onboarding?.siteMockup.openLabel,
    ...Object.fromEntries(['eyebrow', 'heading', 'lead', 'invitation', 'promise']
      .map(key => [`onboarding-${key}`, copy.onboarding?.[key]])),
    ...Object.fromEntries(['play', 'pause', 'resume', 'replay']
      .map(key => [`onboarding-label-${key}`, copy.onboarding?.labels[key]])),
  };
  for (const [id, value] of Object.entries(labels)) {
    if (value !== undefined) html = replaceElement(html, id, escapeHtml(value));
  }
  if (copy.onboarding) {
    const providers = copy.onboarding.providers.map(({name, mark, detail}) => {
      const note = detail ? `<small>${escapeHtml(detail)}</small>` : '';
      return `<li${detail ? ' class="is-example"' : ''}><span class="onboarding-provider-mark" aria-hidden="true">${escapeHtml(mark)}</span><span><strong>${escapeHtml(name)}</strong>${note}</span></li>`;
    });
    html = replaceElement(html, 'onboarding-providers', providers.join(''));
    const examples = copy.onboarding.examples.map(example =>
      `<li><span data-icon="checks" aria-hidden="true"></span>${escapeHtml(example)}</li>`
    );
    html = replaceElement(html, 'onboarding-examples', examples.join(''));
  }
  // The alternatives occupy the same grid cell so swapping roles never resizes the scene.
  for (const key of Object.keys(initialRole?.copy ?? {})) {
    const variants = copy.team.roles.map(role => {
      const hidden = role.id !== initialRole.id;
      return `<span data-team-copy-role="${escapeHtml(role.id)}" aria-hidden="${hidden}">${escapeHtml(role.copy[key])}</span>`;
    });
    html = replaceElement(html, `team-${key}`, `<span class="team-copy-slot">${variants.join('')}</span>`);
  }
  const siteMockup = copy.onboarding?.siteMockup;
  const browserCopy = siteMockup ? {...copy, onboarding: {...copy.onboarding, siteMockup: {
    ...siteMockup,
    html: fillLabels(readFileSync(path.join(publicDir, 'pages', 'workshop-mockup.html'), 'utf8'), copy),
  }}} : copy;
  const {why, pricing, faq, ...clientCopy} = browserCopy;
  const boot = JSON.stringify(clientCopy).replace(/[<>&\u2028\u2029]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return html
    .replace('<!--AIDE_TITLE-->', escapeHtml(copy.hero.title))
    .replace('<!--AIDE_DESCRIPTION-->', escapeHtml(copy.hero.description))
    .replace('<!--AIDE_BOOT-->', `<script>window.AIDE_HERO=${boot};</script>`);
}

/** The original cover is stored losslessly in two Git blobs to fit the upload
 * transport. Consumers see one ordinary PNG; no manual reconstruction needed. */
export function readPublicAsset(relativePath) {
  const filename = path.resolve(publicDir, relativePath);
  if (!filename.startsWith(publicDir + path.sep)) throw new Error('Asset path is outside public/');
  if (existsSync(filename)) return readFileSync(filename);
  if (relativePath === 'assets/blue-glass.png') {
    return Buffer.concat([readFileSync(filename + '.part01'), readFileSync(filename + '.part02')]);
  }
  return readFileSync(filename);
}
