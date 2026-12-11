import {escapeHtml as esc, languagePicker} from '../landing/site/render.mjs';

export const routes = ['checkout','success','error','setup','refund','offer','privacy','consent'];

export function renderFlow({url, copy, strings, document, support, hosts, banner, preview}) {
  const {locale, pricing, ui} = copy;
  const t = Object.fromEntries(Object.entries(strings).map(([k, value]) => [k, value[locale]]));
  const page = url.pathname.slice(1);
  const params = url.searchParams;
  const plan = pricing.plans.find(p => p.id === params.get('plan')) || pricing.plans.find(p => p.id === 'full');
  const currency = Object.hasOwn(pricing.options, params.get('currency')) ? params.get('currency') : pricing.currency;
  const rate = pricing.options[currency][plan.id];
  const query = new URLSearchParams({plan:plan.id, lang:locale, currency});
  const link = (path, hash='') => `/${path}?${esc(query.toString())}${hash}`;
  const home = link('', '#pricing');
  const status = page === 'success' || page === 'error';
  const alternate = code => {
    const next = new URLSearchParams({plan:plan.id, lang:code});
    if (status) {
      next.set('currency',currency);
      if (params.get('id')) next.set('id',params.get('id'));
    }
    return url.pathname + '?' + next;
  };
  const help = esc(support?.url || 'https://t.me/aide_assistantbot');
  const bot = `<a id="crm-bot" href="${help}">${t.bot} ↗</a>`;
  const brand = `<a class="brand" href="${link('','#hero-main')}"><img class="brand-mark" src="/assets/aide-mark.svg" alt="" width="48" height="40">aide.</a>`;
  const titles = {...t, offer:ui.terms, privacy:ui.privacy, consent:ui.consent};
  const docs = ['offer','privacy','consent','refund'].map(p=>`<a href="${link(p)}">${titles[p]}</a>`).join('');
  const price = esc(rate.price);
  const action = (href,label) => `<a class="go" href="${href}">${label} <span>→</span></a>`;
  const ticket = `<aside class="ticket card">
    <div class="row"><small>${t.plan}</small><img src="/assets/aide-mark.svg" width="42" alt=""></div>
    <h2>${esc(plan.name)}</h2><div class="amount"><strong>${price}</strong> / ${ui.month}</div>
    <details open><summary>${t.included}</summary><ul>${plan.features.map(f=>`<li>${esc(f)}</li>`).join('')}</ul></details>
    ${status ? '' : `<a href="${home}">${t.change} ↗</a>`}
  </aside>`;
  const fields = `<label>${t.name}<input name="name" required autocomplete="name" maxlength="120"></label>
    <label>${t.contact}<input name="contact" required maxlength="200" dir="auto"></label>`;
  const submit = label => `<button type="submit" class="go" disabled>${label} →</button><p role="status"></p>`;
  const notice = preview ? `<div class="notice">${t.preview}</div>` : '';
  const terms = `<label class="check"><input required type="checkbox" name="offer"><span>${t.agree} · <a href="${link('offer')}" target="_blank" rel="noopener">${ui.terms} ↗</a></span></label>
    <label class="check"><input required type="checkbox" name="privacy"><span>${t.privacy}<br><a href="${link('privacy')}" target="_blank" rel="noopener">${ui.privacy}</a> · <a href="${link('consent')}" target="_blank" rel="noopener">${ui.consent}</a></span></label>`;
  let body;
  if (page === 'checkout') {
    const rub = currency === 'RUB';
    body = `<div class="grid"><section class="card">
      <h2>${rub ? t.details : t.pay}</h2>
      <form method="post" id="pay-form">
        ${rub ? fields + `<small>${t.receipt}</small>` : ''}
        <p>${rub ? ui.paymentMethods : ui.externalPayment}</p>
        ${terms}
        ${rub ? `<label class="check"><input type="checkbox" name="subscription"><span>${t.recurring.replace('{price}',price)}<br><small>${t.once}</small></span></label>` : ''}
        ${preview ? `<div class="actions">${action(link('success'),t.pay + ' · ' + price)}<a href="${link('error')}">${t.error}</a></div>` : submit(t.pay + ' · ' + price)}
      </form><div class="actions"><a href="${link('refund')}">${ui.refunds}</a>${rub ? bot : ''}</div>
      </section>${ticket}</div>`;
  } else if (status) {
    body = `<div class="grid"><section class="card">
      <div class="symbol">${page==='error' ? '↻' : preview ? '✓' : '…'}</div>
      <p id="pay-sync" role="status">${page==='error' ? t.failed : preview ? t.paidInfo : t.wait}</p>
      <div class="actions">${page==='success' ? action(link('setup'),t.setup) : action(link('checkout'),t.retry)}
      <a href="${help}">${t.support} ↗</a></div>
      ${page==='success' ? `<div class="actions">${bot}<a href="${link('checkout')}">${t.retry}</a></div>` : ''}
      </section>${ticket}</div>`;
  } else if (page === 'setup') {
    const steps = [['start','intro'],['telegram','telegramInfo'],['server','serverInfo'],['finish','done']];
    body = `<div class="grid"><section class="card wizard"><small>${t.demo}</small>
      <ol>${steps.map((_,i)=>`<li ${i===0?'aria-current="step"':''}>0${i+1}</li>`).join('')}</ol>
      ${steps.map(([title,info],i)=>`<section ${i?'hidden':''}><h2 tabindex="-1">${t[title]}</h2><p>${t[info]}</p>
      ${i===2 ? `<p>${esc(plan.features[plan.id==='max'?1:3])}</p><p>${t.hosting} · ${esc(hosts)}</p>` : ''}
      <div class="actions">
      ${i===3 ? action(link('','#hero-main'),copy.nav.demo) : ''}
      ${i>0 && i<3 ? `<button data-step="${i-1}">← ${t.back}</button>` : ''}
      <button data-step="${(i+1)%4}" class="${i===3?'':'go'}">${i===3?t.restart:i===1?t.useBot:t.next} →</button>
      </div></section>`).join('')}</section>${ticket}</div>`;
  } else if (page === 'refund') {
    body = `<div class="grid"><form class="card" method="post" id="refund-form">${fields}
      <label>${t.topic}<select name="topic">${['cancel','return','other'].map(k=>`<option value="${strings[k].ru}">${t[k]}</option>`).join('')}</select></label>
      <label>${t.note}<textarea maxlength="2000" rows="4" name="note"></textarea></label>
      ${submit(t.send)}</form><aside class="card"><p>${t.policy}</p><a href="${help}">${t.support} ↗</a></aside></div>`;
  } else {
    body = `<article class="card paper"><div class="notice">${t.draft}</div>${document.replace(/href="\/(privacy|offer|consent)"/g,(_,p)=>`href="${link(p)}"`)}</article>`;
  }
  const title = preview && page==='success' ? t.paid : titles[page];
  const state = {t, preview, page, plan:plan.id, locale, currency, provider:currency!=='RUB' && page==='checkout' && !preview ? rate.url : null};
  return `<!doctype html><html lang="${locale}"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
    <title>${title} · Aide</title><link rel="icon" href="/assets/favicon.svg">
    <link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/service/style.css">
    <script type="application/json" id="flow">${JSON.stringify(state).replaceAll('<','\\u003c')}</script>
    <script defer src="/service/app.js"></script></head><body>
    ${banner ? `<p class="dev-banner" role="status">${esc(ui.banner)}</p>` : ''}
    <a class="skip-link" href="#main">${ui.skip}</a>
    <header class="bar">${brand}<nav><a href="${home}">${copy.nav.pricing}</a><a href="${link('setup')}">${t.setup}</a><a href="${link('','#faq')}">${ui.faqHeading}</a></nav>${languagePicker(copy,alternate)}</header>
    <main id="main"><a class="back" href="${document || page==='refund' ? link('checkout') : home}">← ${document || page==='refund' ? t.retry : copy.nav.pricing}</a>
    ${document?'':`<h1>${title}</h1>${notice}`}${body}</main>
    <div id="cookie" hidden>${t.cookie} <a href="${link('privacy')}">${ui.privacy}</a> <button type="button">${t.ok}</button></div>
    <footer class="bar">${brand}<nav>${docs}</nav></footer></body></html>`;
}
