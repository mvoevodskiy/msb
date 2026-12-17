import {escapeHtml as esc, languagePicker} from '../landing/site/render.mjs';

export const routes = ['checkout','success','install','error','refund','offer','privacy','consent','invite','business'];

export function setupDialogHtml({ t, feature = '', hosts = '', doneHref, doneLabel }) {
  const steps = [['start','intro'],['telegram','telegramInfo'],['server','serverInfo'],['finish','done']];
  const extra = feature || hosts
    ? `${feature ? `<p>${esc(feature)}</p>` : ''}${hosts ? `<p>${t.hosting} · ${esc(hosts)}</p>` : ''}`
    : '';
  return `<dialog id="setup-dialog" class="setup-dialog" aria-labelledby="setup-dialog-title">
    <div class="setup-top"><p class="setup-kicker">${t.demo}</p>
    <form method="dialog"><button class="setup-close" aria-label="${esc(t.close || t.ok)}">×</button></form></div>
    <h2 id="setup-dialog-title">${t.setup}</h2>
    <ol class="setup-steps">${steps.map((_,i)=>`<li ${i===0?'aria-current="step"':''}>0${i+1}</li>`).join('')}</ol>
    ${steps.map(([title,info],i)=>`<section class="setup-panel" ${i?'hidden':''}><h3 tabindex="-1">${t[title]}</h3><p>${t[info]}</p>
      ${i===2 ? extra : ''}
      <div class="setup-actions">
      ${i>0 && i<3 ? `<button type="button" class="setup-back" data-setup-step="${i-1}">← ${t.back}</button>` : ''}
      ${i===3 ? `<a class="setup-next" href="${doneHref}">${doneLabel} <span>→</span></a>` : ''}
      <button type="button" class="${i===3?'setup-back':'setup-next'}" data-setup-step="${i===3?0:i+1}">${i===3?t.restart:i===1?t.useBot:t.next} →</button>
      </div></section>`).join('')}
    </dialog>`;
}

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
  const orderId = /^site_[a-f0-9]{16}$/.test(params.get('id') || '') ? params.get('id') : '';
  const installQuery = new URLSearchParams({plan:plan.id, lang:locale, currency});
  if (orderId) installQuery.set('id', orderId);
  const installHref = `/install?${esc(installQuery.toString())}`;
  const alternate = code => {
    const next = new URLSearchParams({plan:plan.id, lang:code});
    if (status || page === 'install') {
      next.set('currency',currency);
      if (orderId) next.set('id', orderId);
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
    ${page !== 'checkout' ? '' : `<a href="${home}">${t.change} ↗</a>`}
  </aside>`;
  const submit = label => `<button type="submit" class="go" disabled>${label} →</button><p role="status"></p>`;
  const botReady = `<p id="bot-ready" hidden><a class="go" id="bot-start" href="https://t.me/" target="_blank" rel="noopener">${t.openBot} <span>→</span></a></p>`;
  const setupForms = `<form id="host-token" hidden><label>${t.hostToken}<input name="token" type="password" autocomplete="off" required maxlength="500"></label>
      <button type="submit" class="go">${t.hostSend}</button><p id="host-token-status" role="status"></p></form>
      <section id="ssh-offer" hidden><h2>${t.sshTitle}</h2><pre id="ssh-key"></pre><p>${t.sshCommand}</p><pre id="ssh-command"></pre>
      <form id="ssh-host"><label>${t.sshIp}<input name="host" required maxlength="253" autocomplete="off"></label>
      <button type="submit" class="go">${t.sshSend}</button><p id="ssh-status" role="status"></p></form></section>
      <form id="bot-token" hidden><label>${t.botField}<input name="token" type="password" autocomplete="off" maxlength="200"></label>
      <button type="submit" class="go">${t.botSend}</button><button type="button" id="bot-skip" hidden>${t.botSkip}</button>
      <p id="bot-status" role="status"></p></form>`;
  const inviteForm = `<form id="invite-contact" hidden><p>${t.contactLead}</p>
      <label>${t.name}<input name="name" required autocomplete="name" maxlength="120"></label>
      <label>${t.email}<input name="email" type="email" required autocomplete="email" maxlength="200"></label>
      <small>${t.receipt}</small>
      <label>${t.orderTelegram}<input name="telegram" maxlength="200" autocomplete="off" dir="auto"></label>
      <small>${t.optional}</small>
      TERMS_SLOT
      <button type="submit" class="go">${t.contactSend} →</button><p id="invite-status" role="status"></p></form>`;
  const notice = preview ? `<div class="notice">${t.preview}</div>` : '';
  const terms = `<label class="check"><input required type="checkbox" name="offer"><span>${t.agree} · <a href="${link('offer')}" target="_blank" rel="noopener">${ui.terms} ↗</a></span></label>
    <label class="check"><input required type="checkbox" name="privacy"><span>${t.privacy}<br><a href="${link('privacy')}" target="_blank" rel="noopener">${ui.privacy}</a> · <a href="${link('consent')}" target="_blank" rel="noopener">${ui.consent}</a></span></label>`;
  let body;
  if (page === 'checkout') {
    const rub = currency === 'RUB';
    body = `<div class="grid"><section class="card">
      <h2>${t.details}</h2>
      <form method="post" id="pay-form">
        <label>${t.name}<input name="name" required autocomplete="name" maxlength="120"></label>
        <label>${t.email}<input name="email" type="email" required autocomplete="email" maxlength="200"></label>
        <small>${t.receipt}</small>
        <label>${t.orderTelegram}<input name="telegram" maxlength="200" autocomplete="off" dir="auto"></label>
        <small>${t.optional}</small>
        <p>${rub ? ui.paymentMethods : ui.externalPayment}</p>
        ${terms}
        ${rub ? `<label class="check"><input type="checkbox" name="subscription"><span>${t.recurring.replace('{price}',price)}<br><small>${t.once}</small></span></label>` : ''}
        ${preview ? `<div class="actions">${action(link('success'),t.pay + ' · ' + price)}<a href="${link('error')}">${t.error}</a></div>` : submit(t.pay + ' · ' + price)}
      </form><div class="actions"><a href="${link('refund')}">${ui.refunds}</a>${rub ? bot : ''}</div>
      </section>${ticket}</div>`;
  } else if (page === 'install') {
    body = `<div class="grid"><section class="card">
      <p id="pay-sync" role="status">${preview ? t.hostWait : t.wait}</p>
      ${inviteForm.replace('TERMS_SLOT', terms)}
      ${botReady}
      ${setupForms}
      <div class="actions"><a href="${help}">${t.support} ↗</a></div>
      </section>${ticket}</div>`;
  } else if (status) {
    body = `<div class="grid"><section class="card">
      <div class="payment-status"><div class="symbol" aria-hidden="true">${page==='error' ? '↻' : preview ? '✓' : '…'}</div>
      <p id="pay-sync" role="status">${page==='error' ? t.failed : preview ? t.paidInfo : t.wait}</p></div>
      ${page==='success' ? botReady : ''}
      <div class="actions">${page==='success' ? `<a class="go" id="start-setup" href="${installHref}"${preview ? '' : ' hidden'}>${t.begin} <span>→</span></a>` : action(link('checkout'),t.retry)}
      <a href="${help}">${t.support} ↗</a></div>
      ${page==='success' ? `<div class="actions">${bot}<a href="${link('checkout')}">${t.retry}</a></div>` : ''}
      </section>${ticket}</div>`;
  } else if (page === 'invite') {
    body = `<div class="grid"><section class="card"><p>${t.inviteBad}</p>
      <div class="actions"><a class="go" href="${help}">${t.support} <span>→</span></a><a href="${home}">${copy.nav.pricing}</a></div>
      </section></div>`;
  } else if (page === 'business') {
    body = `<div class="grid"><form class="card" method="post" id="business-form">
      <p>${t.businessLead}</p>
      <label>${t.name}<input name="name" required autocomplete="name" maxlength="120"></label>
      <label>${t.contact}<input name="contact" required autocomplete="email" maxlength="200" dir="auto"></label>
      <label>${t.businessNote}<textarea name="note" required maxlength="4000" rows="6"></textarea></label>
      ${terms}
      ${submit(t.businessSend)}</form><aside class="card"><p>${t.businessSide}</p><a href="${help}">${t.support} ↗</a></aside></div>`;
  } else if (page === 'refund') {
    body = `<div class="grid"><form class="card" method="post" id="refund-form">
      <label>${t.name}<input name="name" required autocomplete="name" maxlength="120"></label>
      <label>${t.email}<input name="email" type="email" required autocomplete="email" maxlength="200"></label>
      <label>${t.topic}<select name="topic">${['cancel','return','other'].map(k=>`<option value="${strings[k].ru}">${t[k]}</option>`).join('')}</select></label>
      <label>${t.note}<textarea maxlength="2000" rows="4" name="note"></textarea></label>
      ${submit(t.send)}</form><aside class="card"><p>${t.policy}</p><a href="${help}">${t.support} ↗</a></aside></div>`;
  } else {
    body = `<article class="card paper"><div class="notice">${t.draft}</div>${document.replace(/href="\/(privacy|offer|consent)"/g,(_,p)=>`href="${link(p)}"`)}</article>`;
  }
  const title = preview && page==='success' ? t.paid : titles[page];
  const state = {t, preview, page, plan:plan.id, locale, currency};
  return `<!doctype html><html lang="${locale}"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
    <title>${title} · Aide</title><link rel="icon" href="/assets/favicon.svg">
    <link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/service/style.css">
    <script type="application/json" id="flow">${JSON.stringify(state).replaceAll('<','\\u003c')}</script>
    <script defer src="/service/app.js"></script></head><body>
    ${banner ? `<p class="dev-banner" role="status">${esc(ui.banner)}</p>` : ''}
    <a class="skip-link" href="#main">${ui.skip}</a>
    <header class="bar">${brand}<nav><a href="${home}">${copy.nav.pricing}</a><button type="button" data-setup-open>${t.setup}</button><a href="${link('','#faq')}">${ui.faqHeading}</a></nav>${languagePicker(copy,alternate)}</header>
    <main id="main"><a class="back" href="${document || page==='refund' ? link('checkout') : home}">← ${document || page==='refund' ? t.retry : copy.nav.pricing}</a>
    ${document?'':`<h1>${title}</h1>${notice}`}${body}</main>
    <div id="cookie" hidden>${t.cookie} <a href="${link('privacy')}">${ui.privacy}</a> <button type="button">${t.ok}</button></div>
    ${setupDialogHtml({
      t, hosts, doneHref: link('', '#hero-main'), doneLabel: copy.nav.demo,
      feature: plan.features[plan.id==='max'?1:3] || '',
    })}
    <footer class="bar">${brand}<nav>${docs}</nav></footer></body></html>`;
}
