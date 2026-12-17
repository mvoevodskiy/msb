import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { createSite } from './server.mjs';
import { loadCopy, renderHero } from '../landing/site/render.mjs';

test('pages come from the yaml and the cookie notice links the drafts', async () => {
  const { server } = createSite();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const home = await fetch(base + '/');
  const html = await home.text();
  assert.equal(home.status, 200);
  assert.match(html, /ИИ-агент/);
  assert.match(html, /Оформить «Только бот»/);
  assert.match(html, /Оформить «Максимальный»/);
  assert.equal(html.includes('/checkout?plan=start"'), false);
  assert.equal(html.includes('Оформить «Старт»'), false);
  assert.match(html, /href="\/checkout\?plan=full"/);
  assert.match(html, /href="\/checkout\?plan=max"/);
  assert.match(html, /15\s000 ₽/);
  assert.match(html, /49\s000 ₽/);
  assert.match(html, /По запросу/);
  assert.match(html, /не является офертой/);
  assert.match(html, /id="aide-voice"/);
  assert.match(html, /href="\/refund"/);
  assert.match(html, /href="\/privacy"/);
  assert.match(html, /href="\/consent"/);
  assert.match(html, /href="\/offer"/);
  assert.equal(html.includes('Бренд не запираем'), false);
  assert.equal(html.includes('Для бизнеса'), true);
  assert.match(html, /href="\/business"/);
  // «Для бизнеса»: страница заявки с описанием текущей ситуации и задач, на всех языках.
  for (const [lang, heading, note] of [['ru', 'Для бизнеса', 'Описание текущей ситуации и задач'],
    ['en', 'For business', 'Description of your current situation and tasks'],
    ['de', 'Für Unternehmen', 'Beschreibung der aktuellen Situation und Aufgaben'],
    ['bg', 'За бизнеса', 'Описание на текущата ситуация и задачите']]) {
    const business = await fetch(base + '/business?lang=' + lang, { redirect: 'manual' });
    assert.equal(business.status, 200, lang);
    const page = await business.text();
    assert.ok(page.includes('<h1>' + heading + '</h1>'), lang);
    assert.ok(page.includes(note), lang);
    assert.match(page, /id="business-form"/);
    assert.match(page, /<textarea name="note" required maxlength="4000"/);
    assert.match(page, /name="contact" required/);
    assert.match(page, /name="offer"/);
    assert.match(page, /name="privacy"/);
    assert.match(page, /class="dev-banner"/);
    assert.equal(page.includes('undefined'), false, lang);
  }
  const style = await fetch(base + '/style.css');
  assert.equal(style.status, 200);
  assert.match(await style.text(), /\.hero\{/);
  const serviceStyle = await fetch(base + '/service/style.css');
  assert.equal(serviceStyle.status, 200);
  assert.match(await serviceStyle.text(), /dev-banner/);
  const voiceStyle = await fetch(base + '/__aide_voice/widget.css');
  assert.equal(voiceStyle.status, 200);
  const voiceStatus = await fetch(base + '/__aide_voice/status');
  assert.equal(voiceStatus.status, 200);
  assert.deepEqual(await voiceStatus.json(), { voice: false, fixture: false });
  const site = parse(readFileSync(path.join(import.meta.dirname, '..', 'content', 'site.yaml'), 'utf8'));
  assert.equal(typeof site.payments.live, 'boolean');
  if (site.dev_banner?.enabled) {
    assert.match(html, /class="dev-banner"/);
    assert.match(html, /не является офертой/);
  const checkout = await (await fetch(base + '/checkout')).text();
  assert.match(checkout, /href="\/service\/style.css"/);
  assert.match(checkout, /name="subscription"/);
  assert.equal(checkout.includes('name="subscription" required'), false);
  assert.equal(checkout.includes('name="subscription" checked'), false);
  assert.match(checkout, /каждый месяц/);
  assert.match(checkout, /id="crm-bot" href="https:\/\/t\.me\/aide_assistantbot"/);
  const success = await (await fetch(base + '/success')).text();
  assert.match(success, /id="crm-bot" href="https:\/\/t\.me\/aide_assistantbot"/);
  const refund = await (await fetch(base + '/refund')).text();
  assert.match(refund, /id="refund-form"/);
  assert.match(refund, /name="email" type="email" required/);
  assert.equal(refund.includes('name="contact"'), false);
  assert.equal(refund.includes('name="telegram"'), false);
  assert.match(refund, /Отменить подписку/);
  } else {
    assert.equal(html.includes('dev-banner'), false);
  }
  const legal = parse(readFileSync(path.join(import.meta.dirname, '..', 'content', 'legal.yaml'), 'utf8'));
  const offer = await (await fetch(base + '/offer')).text();
  assert.match(offer, /юридической силы не имеет/);
  assert.match(offer, /Публичная оферта/);
  if (site.dev_banner?.enabled) assert.match(offer, /class="dev-banner"/);
  assert.equal(offer.includes(legal.inn), true);
  assert.equal(offer.includes(legal.ogrnip), true);
  assert.equal(offer.includes('[ИНН]'), false);
  assert.equal(offer.includes('[ОГРНИП]'), false);
  const consent = await (await fetch(base + '/consent')).text();
  assert.match(consent, /152-ФЗ/);
  const closed = once(server, 'close');
  server.close();
  await closed;
});

test('orders and appeals preserve contact text and refuse card fields before contacting CRM', async t => {
  const seen = [];
  const crm = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seen.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') });
    res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({
      installationId: 'site_test', requestId: 7, status: 'awaiting_payment', paymentUrl: '', bank: 'off',
    }));
  });
  crm.listen(0, '127.0.0.1');
  await once(crm, 'listening');
  const { server } = createSite({ crmUrl: `http://127.0.0.1:${crm.address().port}`, crmToken: 'secret-token' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => Promise.all([server, crm].map(s => new Promise(resolve => s.close(resolve)))));
  const postOrder = body => fetch(base + '/api/orders', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  for (const fields of [{ pan: 'fixture' }, { details: [{ CardNumber: 'fixture' }] }, { details: { CVV: 'fixture' } }]) {
    assert.equal((await postOrder(fields)).status, 400);
  }
  assert.equal(seen.length, 0);

  const contact = 'stepan@example.test';
  const created = await postOrder({
    kind: 'payment', tariffId: 'full', name: 'Ricardo', contact,
    offerAccepted: true, privacyAccepted: true, subscriptionAccepted: true,
  });
  assert.equal(created.status, 201);
  assert.equal(seen[0].path, '/api/site/orders');
  assert.equal(seen[0].auth, 'Bearer secret-token');
  assert.equal(seen[0].body.tariffId, 'full');
  assert.equal(seen[0].body.subscriptionAccepted, true);
  assert.equal(seen[0].body.contact, contact);
  assert.equal(seen[0].body.name, 'Ricardo');
  const appeal = { kind: 'appeal', name: 'Stepan', contact, note: 'Please discard my previous request.' };
  assert.equal((await postOrder(appeal)).status, 201);
  assert.deepEqual(seen[1].body, appeal);

  const success = await (await fetch(base + '/success?plan=max&id=site_0123456789abcdef')).text();
  assert.match(success, /id="start-setup"/);
  assert.match(success, /Начать настройку/);
  assert.match(success, /\/install\?plan=max&amp;lang=ru&amp;currency=RUB&amp;id=site_0123456789abcdef/);
  assert.equal(success.includes('id="host-token"'), false);
  const install = await (await fetch(base + '/install?plan=max&id=site_0123456789abcdef')).text();
  assert.match(install, /id="host-token"/);
  assert.match(install, /id="ssh-offer"/);
  assert.match(install, /id="bot-token"/);
  assert.equal(install.includes('/success'), false);
  const bot = '123456:abcdefghijklmnopqrstuvwxyz';
  const saved = await fetch(base + '/api/orders/site_test/bot-token', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: bot }),
  });
  assert.equal(saved.status, 200);
  assert.equal(seen.at(-1).path, '/api/site/orders/site_test/bot-token');
  assert.equal(seen.at(-1).body.token, bot);
  const offered = await fetch(base + '/api/orders/site_test/host-offer', { method: 'POST' });
  assert.equal(offered.status, 200);
  const addressed = await fetch(base + '/api/orders/site_test/host-address', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ host: '203.0.113.10', pan: '4111' }),
  });
  assert.equal(addressed.status, 400);
  const keyed = await fetch(base + '/api/orders/site_test/host-token', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'na-key' }),
  });
  assert.equal(keyed.status, 200);
  assert.equal(seen.at(-1).body.token, 'na-key');
});

test('the voice prefix is forwarded to the configured upstream', async () => {
  const seen = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seen.push({ path: req.url, token: req.headers['x-aide-voice-proxy-token'], body: Buffer.concat(chunks).toString('utf8') });
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const { server } = createSite({
    voiceUpstream: `http://127.0.0.1:${upstream.address().port}`,
    voiceProxyToken: 'proxy-token',
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const status = await fetch(base + '/__aide_voice/status');
  assert.equal(status.status, 200);
  const answer = await fetch(base + '/__aide_voice/answer', { method: 'POST', body: '{"text":"привет"}' });
  assert.equal(answer.status, 200);
  assert.equal(seen[0].path, '/__aide_voice/status');
  assert.equal(seen[0].token, 'proxy-token');
  assert.equal(seen[1].path, '/__aide_voice/answer');
  assert.equal(seen[1].body, '{"text":"привет"}');
  server.close();
  upstream.close();
  await Promise.all([once(server, 'close'), once(upstream, 'close')]);
});

test('landing locales keep the plan links, demo content and selected language', async t => {
  const {server} = createSite();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  for (const [code, heading] of [['ru', 'Ваш'], ['en', 'Your'], ['de', 'Ihr'], ['bg', 'Вашият']]) {
    const page = await (await fetch(origin + '/?lang=' + code)).text();
    assert.ok(page.includes(`<html lang="${code}">`));
    assert.ok(page.includes(`<h1 id="yaml-h1">${heading}<br>`));
    assert.ok(page.includes(`href="?lang=${code}" aria-current="page"`));
    assert.equal(page.match(/class="faq-item"/g)?.length, 10);
    assert.equal(page.match(/class="language-picker"/g)?.length, 1);
    assert.equal(page.includes('{{ui.'), false);
    const boot = JSON.parse(page.match(/window\.AIDE_HERO=([^<]+)<\/script>/)[1].replace(/;$/, ''));
    const recordings = [
      ...boot.demo.scenarios,
      ...boot.onboarding.turns.flatMap(turn => turn.recording ? [turn.recording] : []),
    ];
    assert.equal(recordings.length, 5);
    for (const recording of recordings) {
      if (code !== 'ru') assert.ok(recording.voiceAudio.endsWith(`-${code}.mp3`));
      assert.ok(recording.durationMs > 0);
      const audio = await fetch(origin + '/' + recording.voiceAudio);
      assert.equal(audio.status, 200);
      assert.match(audio.headers.get('content-type'), /^audio\/mpeg/);
      assert.ok((await audio.arrayBuffer()).byteLength > 1024);
    }
    const comparison = page.match(/<section[^>]+id="why-aide"[^>]*>([\s\S]*?)<\/section>/)?.[1];
    assert.ok(comparison && comparison.includes('ChatGPT'), code);
    assert.ok(page.indexOf('id="onboarding"') < page.indexOf('id="why-aide"'));
    assert.ok(page.indexOf('id="why-aide"') < page.indexOf('id="pricing"'));
    assert.doesNotMatch(comparison, /{{|undefined/);
    for (const task of ['files', 'memory', 'schedule']) {
      assert.ok(comparison.includes(`aria-controls="why-result-${task}"`));
      assert.ok(comparison.includes(`id="why-result-${task}"`));
    }
    for (const plan of ['full', 'max']) assert.ok(page.includes('/checkout?plan=' + plan));
    assert.ok(page.includes('href="/business'));
    assert.equal(page.includes('/checkout?plan=start'), false);
    if (code === 'en' || code === 'de') {
      assert.doesNotMatch(page.split('<main>')[1].split('</main>')[0], /[А-Яа-яЁё]/u);
    }
  }
  const fallback = await (await fetch(origin + '/?lang=unknown')).text();
  assert.match(fallback, /<html lang="ru">/);
});

test('alternative currencies need complete prices and hosted checkout links', () => {
  const tariffs = parse(readFileSync(new URL('../content/tariffs.yaml', import.meta.url), 'utf8'));
  tariffs.alternative_payments = {EUR: {enabled: false}};
  assert.doesNotMatch(renderHero(loadCopy('de', tariffs)), /data-currency=/);
  const eur = tariffs.alternative_payments.EUR;
  eur.enabled = true;
  assert.throws(() => loadCopy('de', tariffs), /EUR\/full/);
  for (const {id} of tariffs.plans) {
    eur[id] = {amount: 12.34, checkout_url: 'https://example.invalid/' + id};
  }
  assert.throws(() => loadCopy('de', tariffs), /EUR.*reference_param/);
  eur.reference_param = ' ';
  assert.throws(() => loadCopy('de', tariffs), /EUR.*reference_param/);
  eur.reference_param = 'order_ref';
  const page = renderHero(loadCopy('de', tariffs));
  assert.match(page, /data-currency="EUR"/);
  assert.match(page, /12,34\s€/);
  assert.ok(!page.includes('example.invalid'));
  assert.ok(page.includes('/checkout?plan=full&amp;lang=de&amp;currency=EUR'));
  tariffs.alternative_payments.USD = structuredClone(eur);
  for (const {id} of tariffs.plans) tariffs.alternative_payments.USD[id].checkout_url += '/usd';
  for (const [locale, code] of Object.entries({ru: 'RUB', en: 'USD', bg: 'USD', de: 'EUR'})) {
    const html = renderHero(loadCopy(locale, tariffs));
    assert.ok(html.includes(`aria-pressed="true" data-currency="${code}"`));
    const full = code === 'RUB' && locale === 'ru' ? '/checkout?plan=full' : '/checkout?plan=full&amp;lang=' + locale + '&amp;currency=' + code;
    assert.ok(html.includes(`href="${full}"`), locale + ' ' + code);
    assert.equal(html.includes('/checkout?plan=start'), false);
  }
  eur.full.checkout_url = 'javascript:void(0)';
  assert.throws(() => loadCopy('en', tariffs), /EUR\/full/);
});

test('preview keeps plan and currency across all service pages without posting orders', async t => {
  const {server} = createSite({preview:true});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port;
  for (const [lang,currency] of Object.entries({ru:'RUB',en:'USD',de:'EUR',bg:'USD'})) {
    const landing = await (await fetch(base + '/?lang=' + lang)).text();
    const links = [...landing.matchAll(/href="(\/checkout\?plan=[^"]+)"/g)];
    assert.equal(links.length,2);
    for (const [,link] of links) {
      const url = new URL(link.replaceAll('&amp;','&'),base);
      const plan = url.searchParams.get('plan');
      for (const page of ['checkout','refund','error','success','install','privacy','offer','consent']) {
        url.pathname = '/' + page;
        const result = await fetch(url);
        assert.equal(result.status,200,url.href);
        const html = await result.text();
        assert.ok(html.includes(`<html lang="${lang}">`));
        assert.equal(html.match(/<h1>/g)?.length,1);
        assert.doesNotMatch(html,/undefined|example\.invalid|{{|\[ИНН\]/);
        if (page === 'checkout') {
          assert.match(html,/name="name" required/);
          assert.match(html,/name="email" type="email" required/);
          assert.match(html,/name="telegram"/);
          assert.equal(/name="telegram"[^>]*required/.test(html), false);
        }
        if (page === 'checkout' || page === 'success') {
          assert.match(html, /id="setup-dialog"/);
          assert.match(html, /data-setup-open/);
          assert.equal(html.includes('/setup'), false);
        }
        const state = JSON.parse(html.match(/id="flow">([^<]+)</)[1]);
        assert.deepEqual([state.plan,state.locale,state.currency],[plan,lang,currency]);
        assert.ok(html.includes(`plan=${plan}&amp;lang=${lang}&amp;currency=${currency}`));
      }
    }
  }
  const moved = await fetch(base + '/setup?lang=en&plan=start', { redirect: 'manual' });
  assert.equal(moved.status, 302);
  assert.equal(moved.headers.get('location'), '/?setup=1&lang=en');
  const home = await (await fetch(base + '/?lang=en&setup=1')).text();
  assert.match(home, /id="setup-dialog"/);
  assert.match(home, /data-setup-open/);
  const manual = await (await fetch(base + '/checkout?lang=bg&plan=start&currency=EUR')).text();
  // Прежний «Старт» с сайта не продаётся: страница оплаты открывается с тарифом «Только бот».
  assert.ok(manual.includes('/success?plan=full&amp;lang=bg&amp;currency=EUR'));
  assert.equal(manual.includes('plan=start'), false);
  assert.equal((await fetch(base + '/api/orders',{method:'POST'})).status,403);
});

test('hosted checkout creates a linked CRM request without starting a RUB payment', async t => {
  const {DatabaseSync} = await import('node:sqlite');
  const {migratePortal} = await import('../../overlay/crm-portal/portal-schema.mjs');
  const {createPortalDesk} = await import('../../overlay/crm-portal/portal-desk.mjs');
  const db = new DatabaseSync(':memory:');
  migratePortal(db);
  let bankCalls = 0;
  const desk = createPortalDesk({db, config:{portalJobsUrl:'http://localhost',portalServiceToken:'test'},
    fetchImpl:async () => { bankCalls++; throw Error(); }});
  const requests = [];
  const crm = http.createServer(async (req,res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(req.url);
    const order = await desk.openSiteOrder(body,true);
    res.writeHead(201).end(JSON.stringify(order));
  });
  crm.listen(0,'127.0.0.1');
  await once(crm,'listening');
  const {server,content} = createSite({crmUrl:'http://127.0.0.1:' + crm.address().port,crmToken:'test'});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => {server.close(); crm.close(); db.close();});
  for (const currency of ['EUR','USD']) {
    content.tariffs.alternative_payments[currency] = {enabled:true,reference_param:'ref',
      full:{amount:17,checkout_url:'https://example.invalid/pay?plan=full'}};
    const submit = contact => fetch('http://127.0.0.1:' + server.address().port + '/api/orders',{
      method:'POST',body:JSON.stringify({kind:'payment',currency,tariffId:'full',name:'Anna',contact,
        offerAccepted:true,privacyAccepted:true,amount:1})});
    assert.equal((await submit('')).status,400);
    const contact = 'stepan@example.test';
    const response = await submit(contact);
    assert.equal(response.status, 201);
    const result = await response.json();
    assert.equal(result.paymentUrl,'https://example.invalid/pay?plan=full&ref=' + result.installationId);
    const row = db.prepare('SELECT name,body FROM portal_payment_requests WHERE id=?').get(result.requestId);
    assert.equal(row.name,'Anna');
    for (const value of [result.installationId,contact,'17 ' + currency,'full']) assert.ok(row.body.includes(value));
  }
  assert.deepEqual(requests,['/api/site/external-orders','/api/site/external-orders']);
  assert.equal(bankCalls,0);
});

test('business requests need a description and the legacy start plan is refused', async t => {
  const seen = [];
  const crm = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seen.push({ path: req.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') });
    res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({
      installationId: 'site_0123456789abcdef', requestId: 9, status: 'lead', paymentUrl: '', bank: 'off',
    }));
  });
  crm.listen(0, '127.0.0.1');
  await once(crm, 'listening');
  const { server } = createSite({ crmUrl: 'http://127.0.0.1:' + crm.address().port, crmToken: 'secret-token', orderLimit: false });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  t.after(() => Promise.all([server, crm].map(x => new Promise(resolve => x.close(resolve)))));
  const postOrder = body => fetch(base + '/api/orders', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const good = { kind: 'business', name: 'Олег', contact: 'oleg@example.test', note: 'Три отдела, нужна связка ботов и интеграция с CRM.',
    offerAccepted: true, privacyAccepted: true };
  for (const bad of [{ ...good, note: '' }, { ...good, note: '   ' }, { ...good, note: undefined }, { ...good, note: 'я'.repeat(4001) },
    { ...good, contact: '' }, { ...good, name: '' }, { ...good, offerAccepted: false }, { ...good, privacyAccepted: false }]) {
    assert.equal((await postOrder(bad)).status, 400, JSON.stringify(bad).slice(0, 80));
  }
  assert.equal(seen.length, 0);
  const long = 'Задача для отдела продаж. '.repeat(150).trim();
  assert.ok(long.length > 500 && long.length <= 4000);
  const created = await postOrder({ ...good, note: long, tariffId: 'business' });
  assert.equal(created.status, 201);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].path, '/api/site/orders');
  assert.deepEqual(seen[0].body, { ...good, note: long });

  for (const start of [{ kind: 'payment', tariffId: 'start', name: 'Старый', contact: 's@example.test', offerAccepted: true, privacyAccepted: true },
    { kind: 'payment', tariffId: 'start', currency: 'EUR', name: 'Старый', contact: 's@example.test', offerAccepted: true, privacyAccepted: true }]) {
    const refused = await postOrder(start);
    assert.equal(refused.status, 400);
    assert.match((await refused.json()).message, /больше не продаётся/);
  }
  assert.equal(seen.length, 1);
  const checkout = await (await fetch(base + '/checkout?plan=full')).text();
  assert.match(checkout, /Только бот/);
  assert.match(checkout, /15\s000 ₽/);
  assert.match(checkout, /Полный функционал без ограничений/);
});

test('checkout names card, SberPay and AlfaPay instead of SBP in every locale', async t => {
  const { server } = createSite();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port;
  for (const [lang, text] of [['ru', 'Картой, SberPay или AlfaPay в Т-Банке'], ['en', 'Pay by card, SberPay or AlfaPay through T-Bank'],
    ['de', 'Mit Karte, SberPay oder AlfaPay über T-Bank'], ['bg', 'С карта, SberPay или AlfaPay в Т-Банк']]) {
    const checkout = await (await fetch(base + '/checkout?plan=max&lang=' + lang)).text();
    assert.ok(checkout.includes(text), lang);
    assert.equal(/СБП|\bSBP\b/.test(checkout), false, lang);
    const home = await (await fetch(base + '/?lang=' + lang)).text();
    assert.equal(/СБП|\bSBP\b/.test(home), false, lang);
  }
  assert.deepEqual(parse(readFileSync(path.join(import.meta.dirname, '..', 'content', 'tariffs.yaml'), 'utf8')).payment.methods, ['карта', 'SberPay', 'AlfaPay']);
});

test('success hides Start setup until payment is confirmed, paid pages omit Change plan', async t => {
  const { server } = createSite();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port;
  const success = await (await fetch(base + '/success?plan=max&id=site_0123456789abcdef')).text();
  assert.match(success, /<a class="go" id="start-setup"[^>]* hidden>/);
  assert.equal(success.replace(/<script[\s\S]*?<\/script>/g, '').includes('Сменить тариф'), false);
  const install = await (await fetch(base + '/install?plan=max&id=site_0123456789abcdef')).text();
  assert.equal(install.replace(/<script[\s\S]*?<\/script>/g, '').includes('Сменить тариф'), false);
  const checkout = await (await fetch(base + '/checkout?plan=max')).text();
  assert.ok(checkout.replace(/<script[\s\S]*?<\/script>/g, '').includes('Сменить тариф'));
  const app = await (await fetch(base + '/service/app.js')).text();
  assert.match(app, /if \(begin\) begin\.hidden = !held;/);
});

test('install resumes polling after the bot token or a prepared bot and shows its own message', async t => {
  const { server } = createSite();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port;
  const install = await (await fetch(base + '/install?plan=max&id=site_0123456789abcdef')).text();
  const state = JSON.parse(install.match(/<script type="application\/json" id="flow">([^<]+)<\/script>/)[1]);
  assert.equal(state.t.botSkipQueued, 'Подбираем готового бота. Страница обновится сама.');
  for (const [lang, text] of [['en', 'Assigning a prepared bot. This page will update automatically.'],
    ['de', 'Ein vorbereiteter Bot wird zugewiesen. Diese Seite aktualisiert sich automatisch.'],
    ['bg', 'Подбираме подготвен бот. Страницата ще се обнови автоматично.']]) {
    const page = await (await fetch(base + '/install?plan=max&lang=' + lang + '&id=site_0123456789abcdef')).text();
    const localized = JSON.parse(page.match(/<script type="application\/json" id="flow">([^<]+)<\/script>/)[1]);
    assert.equal(localized.t.botSkipQueued, text, lang);
  }
  const app = await (await fetch(base + '/service/app.js')).text();
  assert.match(app, /accepted\(t\.botQueued\)/);
  assert.match(app, /accepted\(t\.botSkipQueued \|\| t\.botQueued\)/);
  assert.match(app, /polls = 0;\s*refresh\(\);/);
  assert.match(app, /if \(again \|\| botAccepted\) later\(\);/);
  assert.match(app, /botForm\.hidden = botAccepted \? true : !needBot;/);
});
