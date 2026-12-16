#!/usr/bin/env node
// Полный путь клиента на проде: заказ на сайте → персона в CRM → подтверждение оплаты → Портал создаёт VM
// на NetAngels (площадка пула) → установка бота → токен бота → бот на связи → сообщение Михаилу.
// После прогона (и при ошибке) всё тестовое удаляется: VM (с проверкой через API NetAngels), записи пулов,
// назначение в хранилище авторизаций, установка Портала, заказ и персона в CRM. Итог — в tools/e2e/history.jsonl.
// Секреты: NETANGELS_API_KEY и TG_TEST_BOT из .env репозитория, токены Портала и CRM не покидают сервер.
// Оплата — подтверждение внешней оплаты сотрудником в CRM (живой банк не трогаем), авторизация агента — заглушка.
// Запуск и параметры: tools/e2e/README.md.

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const HISTORY = path.join(HERE, 'history.jsonl');
const NA_API = 'https://api-ms.netangels.ru';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function parseArgs(argv) {
  const out = { tariff: 'max', deployHost: 'mp-mv-deploy', site: 'https://aide.win', timeoutMin: 40, commit: true, cleanupOnly: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const next = () => { const v = argv[i + 1]; if (v === undefined) throw new Error('нет значения у ' + key); i += 1; return v; };
    if (key === '--tariff') out.tariff = next();
    else if (key === '--host') out.host = next();
    else if (key === '--deploy-host') out.deployHost = next();
    else if (key === '--site') out.site = next().replace(/\/+$/, '');
    else if (key === '--timeout-min') out.timeoutMin = Number(next());
    else if (key === '--no-commit') out.commit = false;
    else if (key === '--email-example') out.emailExample = true;
    else if (key === '--cleanup-only') out.cleanupOnly = next();
    else if (key === '--run-id') out.runId = next();
    else if (key === '--help' || key === '-h') out.help = true;
    else throw new Error('неизвестный флаг: ' + key);
  }
  if (!['max', 'full'].includes(out.tariff)) throw new Error('--tariff max|full');
  if (out.runId !== undefined && !/^\d{8}t\d{4}-[0-9a-f]{4}$/.test(out.runId)) throw new Error('--run-id вида 20261216t1200-ab12');
  if (out.tariff === 'full' && !out.host && !out.help && !out.cleanupOnly) throw new Error('для full нужен --host user@ip[:port]');
  return out;
}

export function readEnvFile(file) {
  const env = {};
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = /^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (m) env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
  return env;
}

export function redactor(secrets) {
  const list = secrets.filter((s) => s && s.length >= 8);
  return (text) => list.reduce((acc, s) => acc.split(s).join('<secret>'), String(text));
}

const b64 = (value) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64');

export function createRemote(host, redact) {
  function bash(script, timeoutMs = 120000) {
    try {
      return execFileSync('ssh', ['-o', 'BatchMode=yes', host, 'bash -s'], { input: script, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 8 << 20 });
    } catch (err) {
      throw new Error('ssh ' + host + ': ' + redact(String(err.stderr || err.message)).slice(0, 400));
    }
  }
  function parse(out) {
    const lines = String(out).trimEnd().split('\n');
    const status = Number(lines.pop());
    let body = null;
    try { body = JSON.parse(lines.join('\n') || 'null'); } catch { body = { raw: redact(lines.join('\n')).slice(0, 300) }; }
    return { status, body };
  }
  // Портал: сервисный токен читается из env на сервере и наружу не выходит.
  function portal(method, urlPath, body) {
    const data = body === undefined ? '' : b64(body);
    return parse(bash('set -euo pipefail\nT=$(grep "^PORTAL_SERVICE_TOKEN=" ~/msb-updates/env | cut -d= -f2-)\n'
      + 'printf %s "' + data + '" | base64 -d | curl -s -m 60 -w "\\n%{http_code}" -X ' + method
      + ' -H "Authorization: Bearer $T" -H "content-type: application/json" ' + (data ? '--data-binary @- ' : '')
      + '"http://127.0.0.1:8788' + urlPath + '"\n'));
  }
  // CRM: вход сотрудником внутри контейнера (ADMIN_EMAIL/ADMIN_PASSWORD из его окружения).
  function crm(method, urlPath, body) {
    // Сессия сотрудника кэшируется в контейнере (/tmp, 0600): у входа предел 40 попыток за 15 минут с адреса.
    const js = 'import fs from "node:fs";const base="http://127.0.0.1:3000", origin="https://crm.aide.win", file="/tmp/e2e-crm-session.json";'
      + 'async function login(){const r=await fetch(base+"/api/auth/login",{method:"POST",headers:{origin,"content-type":"application/json"},body:JSON.stringify({email:process.env.ADMIN_EMAIL,password:process.env.ADMIN_PASSWORD})});'
      + 'if(!r.ok){console.log(JSON.stringify({error:"crm_login_"+r.status}));console.log(r.status);process.exit(0);}'
      + 'const s={cookie:String(r.headers.get("set-cookie")||"").split(";")[0],csrf:(await r.json()).csrfToken};fs.writeFileSync(file,JSON.stringify(s),{mode:0o600});return s;}'
      + 'let s=null;try{s=JSON.parse(fs.readFileSync(file,"utf8"));}catch{s=await login();}'
      + 'const body=' + JSON.stringify(body === undefined ? null : body) + ';'
      + 'const send=(x)=>fetch(base+' + JSON.stringify(urlPath) + ',{method:' + JSON.stringify(method) + ',headers:{origin,cookie:x.cookie,"x-csrf-token":x.csrf,"content-type":"application/json"},body:body===null?undefined:JSON.stringify(body)});'
      + 'let r=await send(s);if(r.status===401||r.status===403&&(await r.clone().text()).includes("CSRF")){s=await login();r=await send(s);}'
      + 'console.log(await r.text());console.log(r.status);';
    return parse(bash("docker exec -i clientdesk-app-1 node --input-type=module - <<'JS'\n" + js + '\nJS\n'));
  }
  // Команда на VM клиента ключом Портала (hub_install) с сервера деплоя.
  function vm(card, command) {
    const user = card.adminKeyInstalled ? 'msb-admin' : (card.sshUser || 'root');
    const sudo = user === 'root' ? '' : 'sudo -n ';
    return bash('ssh -i ~/msb-updates/data/ssh/hub_install -o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=no '
      + '-o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -p ' + Number(card.port || 22) + ' ' + user + '@' + card.host
      + " '" + sudo + "bash -s' <<'VM'\n" + command + '\nVM\n', 60000);
  }
  // Поддельное уведомление банка: Token считается в контейнере Портала из TBANK_PASSWORD, наружу не выходит.
  function bankNotice(installationId) {
    const js = 'import fs from "node:fs";import { tbankToken } from "/app/src/payments/tbank.mjs";import { tbankFromEnv } from "/app/src/config.mjs";'
      + 'const id=' + JSON.stringify(installationId) + ';const cfg=tbankFromEnv(process.env);'
      + 'const raw=JSON.parse(fs.readFileSync("/data/jobs/payments.json","utf8"));const list=Array.isArray(raw)?raw:Object.values(raw);'
      + 'const row=list.filter((r)=>r&&r.installation_id===id&&r.payment_id).pop();'
      + 'if(!row){console.log(JSON.stringify({error:"no_payment_row"}));console.log(404);process.exit(0);}'
      + 'const notice={TerminalKey:cfg.terminalId,OrderId:row.order_id,Success:true,Status:"CONFIRMED",PaymentId:row.payment_id,ErrorCode:"0",Amount:row.amount};'
      + 'notice.Token=tbankToken(notice,cfg.password);'
      + 'const r=await fetch("http://127.0.0.1:"+(process.env.PORT||8788)+"/v1/payments/tbank/notify",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(notice)});'
      + 'console.log(JSON.stringify({answer:await r.text(),sandbox:cfg.sandbox,order:row.order_id}));console.log(r.status);';
    return parse(bash("docker exec -i msb-updates node --input-type=module - <<'JS'\n" + js + '\nJS\n'));
  }
  // Журнал доставок уведомлений Портала по установке (без текстов писем).
  function deliveries(installationId) {
    const out = bash("python3 - <<'PY'\nimport json\nimport os\nf='/home/mvoevodskiy/msb-updates/data/jobs/deliveries.json'\nraw=json.load(open(f)) if os.path.exists(f) else []\nid=" + JSON.stringify(installationId)
      + "\nrows=[{'key':s,'transport':s.split(':')[0],'status':'sent'} if isinstance(s,str) else s for s in (raw if isinstance(raw,list) else [])]\n"
      + "print(json.dumps([{'key':str(r.get('key',''))[:120],'transport':r.get('transport'),'status':r.get('status')} for r in rows if id in json.dumps(r)]))\nPY\n");
    try { return JSON.parse(out); } catch { return []; }
  }
  function adminTgId() {
    const out = bash('grep "^INSTALLER_ADMIN_TG_IDS=" ~/msb-updates/env | cut -d= -f2- | cut -d, -f1').trim();
    if (!/^\d{3,20}$/.test(out)) throw new Error('нет INSTALLER_ADMIN_TG_IDS на Портале');
    return out;
  }
  return { bash, portal, crm, vm, adminTgId, bankNotice, deliveries };
}

export function createNetangels(apiKey, fetchImpl = fetch) {
  let bearer = '';
  async function token() {
    if (bearer) return bearer;
    const r = await fetchImpl(NA_API + '/api/v1/account/token/', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ api_key: apiKey }) });
    if (!r.ok) throw new Error('netangels token ' + r.status);
    const j = await r.json();
    bearer = j.token || j.access_token || '';
    if (!bearer) throw new Error('netangels token missing');
    return bearer;
  }
  async function call(method, urlPath, body) {
    const r = await fetchImpl(NA_API + urlPath, { method, headers: { authorization: 'Bearer ' + await token(), accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: r.status, json };
  }
  return {
    async vm(id) {
      const r = await call('GET', '/api/v1/cloud/vms/' + id + '/');
      if (r.status === 404) return null;
      if (r.status >= 400) throw new Error('netangels vm ' + r.status);
      return { id: String(r.json?.id), state: String(r.json?.state || ''), tariff: r.json?.tariff || null, ip: r.json?.main_ip || null, name: r.json?.name || '' };
    },
    async remove(id) { return (await call('DELETE', '/api/v1/cloud/vms/' + id + '/', { archived: false })).status; },
    async list() { const r = await call('GET', '/api/v1/cloud/vms/'); return Array.isArray(r.json?.entities) ? r.json.entities : Array.isArray(r.json) ? r.json : []; },
  };
}

export function gone(vm) {
  return vm === null || /^(deleted|removed|archived)$/i.test(vm?.state || '');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { console.log(fs.readFileSync(path.join(HERE, 'README.md'), 'utf8')); return 0; }
  const env = readEnvFile(path.join(REPO, '.env'));
  for (const key of ['NETANGELS_API_KEY', 'TG_TEST_BOT']) if (!env[key]) throw new Error('нет ' + key + ' в .env');
  const redact = redactor([env.NETANGELS_API_KEY, env.TG_TEST_BOT]);
  const remote = createRemote(opts.deployHost, redact);
  const na = createNetangels(env.NETANGELS_API_KEY);
  const runId = opts.runId || new Date().toISOString().replace(/[-:]/g, '').slice(0, 13).toLowerCase() + '-' + randomBytes(2).toString('hex');
  // Почта клиента — ящик бота (plus-адрес), письмо проверяется в нём; --email-example — запасной вариант @example.com.
  const email = opts.emailExample ? 'e2e+' + runId + '@example.com' : 'mvoevodskiy+e2e-' + runId + '@mail.grokbot.com';
  const started = Date.now();
  const steps = [];
  const state = { installationId: opts.cleanupOnly || '', vmId: '', vmTariff: null, modelId: '', authId: '', card: null };
  const log = (text) => console.log('[' + new Date().toLocaleTimeString('ru-RU', { timeZone: 'Europe/Moscow' }) + '] ' + redact(text));

  async function step(name, fn, { soft = false } = {}) {
    const t0 = Date.now();
    log('▶ ' + name);
    try {
      const detail = await fn();
      steps.push({ name, ok: true, ms: Date.now() - t0, detail: detail ? redact(String(detail)).slice(0, 300) : '' });
      log('✔ ' + name + (detail ? ': ' + detail : ''));
      return true;
    } catch (err) {
      steps.push({ name, ok: false, ms: Date.now() - t0, detail: redact(String(err?.message || err)).slice(0, 500) });
      log('✖ ' + name + ': ' + (err?.message || err) + (soft ? ' (продолжаю: заказ создан)' : ''));
      if (soft && state.installationId) return false;
      throw err;
    }
  }
  const must = (cond, text) => { if (!cond) throw new Error(text); };
  const warnings = [];
  const warn = (code, text) => {
    if (code === 'telegram_unreachable') state.tgWarning = true;
    if (!warnings.some((x) => x.code === code)) { warnings.push({ code, text }); log('⚠ ' + text); }
  };

  async function card() {
    const r = remote.crm('POST', '/api/portal/installations/' + state.installationId + '/actions', { type: 'status' });
    must(r.status === 200 && r.body?.installation, 'статус установки: ' + r.status + ' ' + JSON.stringify(r.body).slice(0, 200));
    state.card = r.body.installation;
    if (state.card.providerServerId && !state.vmId) state.vmId = String(state.card.providerServerId);
    return state.card;
  }
  async function waitFor(what, test, timeoutMs, everyMs = 20000) {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
      last = await card();
      const verdict = await test(last);
      if (verdict === true) return last;
      if (typeof verdict === 'string') throw new Error(what + ': ' + verdict);
      await sleep(everyMs);
    }
    throw new Error(what + ': не дождались за ' + Math.round(timeoutMs / 60000) + ' мин, статус ' + last?.status + ' ' + (last?.error || ''));
  }
  const site = async (urlPath, body) => {
    const r = await fetch(opts.site + urlPath, { method: 'POST', headers: { 'content-type': 'application/json', origin: opts.site }, body: JSON.stringify(body || {}) });
    let json = null;
    try { json = await r.json(); } catch { json = null; }
    return { status: r.status, body: json };
  };

  let failed = null;
  if (!opts.cleanupOnly) {
    try {
      await step('Портал жив, площадка NetAngels включена', async () => {
        const r = remote.portal('GET', '/v1/pools');
        must(r.status === 200, 'GET /v1/pools ' + r.status);
        const p = r.body.platform || {};
        must(p.enabled && p.provider === 'netangels' && p.mode === 'replace', 'площадка: ' + JSON.stringify(p));
        return 'платформа netangels/replace, источник ' + p.source;
      });
      await step('Заглушки: модель в пул и авторизация cursor в хранилище', async () => {
        const model = remote.portal('POST', '/v1/pools/models', { provider: 'e2e', env_key: 'E2E_DUMMY_MODEL_KEY', label: 'e2e-' + runId, secret: 'e2e-dummy-' + runId });
        must(model.status === 201, 'модель: ' + model.status + ' ' + JSON.stringify(model.body));
        state.modelId = model.body.id;
        const files = [{ path: '.config/cursor/auth.json', content_b64: b64({ accessToken: 'e2e-dummy-' + runId, refreshToken: 'e2e-dummy-' + runId }) }];
        const auth = remote.portal('POST', '/v1/pools/auths', { agent: 'cursor', label: 'e2e-' + runId, files });
        must(auth.status === 201, 'авторизация: ' + auth.status + ' ' + JSON.stringify(auth.body));
        state.authId = auth.body.id;
        return 'модель ' + state.modelId + ', авторизация ' + state.authId;
      });
      await step('Заказ на сайте (тариф ' + opts.tariff + ')', async () => {
        const r = await site('/api/orders', { name: 'E2E ' + runId, kind: 'payment', email, contact: email, telegram: '', currency: 'RUB', tariffId: opts.tariff, offerAccepted: true, privacyAccepted: true, subscriptionAccepted: false });
        if (r.body?.installationId) state.installationId = r.body.installationId;
        must(r.status === 201 && /^site_[a-f0-9]{16}$/.test(state.installationId), 'POST /api/orders ' + r.status + ' ' + JSON.stringify(r.body).slice(0, 200)
          + (r.status === 503 ? ' — клиент видит «Оплата временно недоступна» (режим банка сайта и Портала не совпадает?)' : ''));
        state.paymentUrl = r.body.paymentUrl || '';
        return state.installationId + (r.body.paymentUrl ? ', ссылка банка выдана' : ', без ссылки банка');
      }, { soft: true });
      await step('Платёжная страница банка открывается (не платим)', async () => {
        must(/^https:\/\/([a-z0-9-]+\.)*(tbank\.ru|tinkoff\.ru|tbank-online\.com)\//.test(state.paymentUrl), 'ссылка не банка: ' + String(state.paymentUrl).slice(0, 60));
        const page = await fetch(state.paymentUrl, { redirect: 'follow' });
        must(page.status === 200, 'страница банка ' + page.status);
        return new URL(state.paymentUrl).host + ' → ' + page.status;
      });
      await step('Персона и заказ в CRM', async () => {
        const r = remote.crm('GET', '/api/portal');
        must(r.status === 200, 'GET /api/portal ' + r.status);
        const text = JSON.stringify(r.body);
        must(text.includes(state.installationId), 'заказа нет в CRM');
        must(text.includes(email), 'почты клиента нет в CRM');
        return 'есть';
      });
      await step('Банк: поддельное уведомление CONFIRMED (подпись живым паролем терминала на сервере)', async () => {
        const r = remote.bankNotice(state.installationId);
        must(r.status === 200 && r.body?.answer === 'OK', 'notify ' + r.status + ' ' + JSON.stringify(r.body).slice(0, 200));
        state.orderId = r.body.order;
        const s = await site('/api/orders/' + state.installationId + '/sync');
        must(s.status === 200, 'sync ' + s.status + ' ' + JSON.stringify(s.body).slice(0, 200));
        return 'Портал ответил OK, заказ ' + r.body.order + ', режим ' + (r.body.sandbox ? 'песочница' : 'боевой') + ', статус на сайте ' + s.body?.status;
      });
      await step('Письмо клиенту отправлено (журнал доставок Портала)', async () => {
        const deadline = Date.now() + 90000;
        let rows = [];
        while (Date.now() < deadline) {
          rows = remote.deliveries(state.installationId);
          if (rows.some((x) => /email/i.test(x.transport || x.key || '') && x.status === 'sent')) break;
          await sleep(10000);
        }
        must(rows.some((x) => /email/i.test(x.transport || x.key || '') && x.status === 'sent'), 'письма нет: ' + JSON.stringify(rows).slice(0, 200));
        return 'отправлено на ' + email + ' (приход в ящик проверяется отдельно)';
      }, { soft: true });
      if (opts.tariff === 'full') {
        await step('Сервер клиента по SSH (адрес)', async () => {
          const m = /^(?:([a-z_][a-z0-9_-]*)@)?(.+)$/.exec(opts.host);
          const r = await site('/api/orders/' + state.installationId + '/host-address', { host: m[2], sshUser: m[1] || 'root' });
          must(r.status < 300, 'host-address ' + r.status + ' ' + JSON.stringify(r.body).slice(0, 200));
          return opts.host.replace(/^[^@]*@/, '');
        });
      }
      await step('Токен бота клиента (TG_TEST_BOT)', async () => {
        const r = await site('/api/orders/' + state.installationId + '/bot-token', { token: env.TG_TEST_BOT });
        must(r.status < 300, 'bot-token ' + r.status + ' ' + JSON.stringify(r.body).slice(0, 200));
        return 'принят, статус ' + (r.body?.status || '?');
      });
      if (opts.tariff === 'max') {
        await step('Портал создал VM на NetAngels', async () => {
          const c = await waitFor('VM', (x) => (x.providerServerId && x.host ? true : (x.status === 'failed' ? x.error || 'failed' : false)), 10 * 60000, 15000);
          const vm = await na.vm(state.vmId);
          state.vmTariff = vm?.tariff || null;
          return 'VM ' + state.vmId + ' ' + c.host + ', тариф ' + (vm?.tariff || '?') + ', состояние ' + (vm?.state || '?');
        });
      }
      await step('Система и бот установлены на сервере', async () => {
        const c = await waitFor('установка бота', (x) => (x.botInstalled ? true : (/failed|error/.test(x.status) || x.error === 'bot_token_write_failed' ? x.error || x.status : false)), opts.timeoutMin * 60000);
        // Недоступность Telegram с VM — не блокирует прогон (решение владельца 16.12.2026): Портал пишет предупреждение.
        if ((c.warnings || []).includes('telegram_unreachable')) warn('telegram_unreachable', 'VM без связи с api.telegram.org, установка продолжена');
        return 'бот установлен, статус ' + c.status + (state.tgWarning ? ' (ПРЕДУПРЕЖДЕНИЕ: VM без связи с Telegram)' : '');
      });
      await step('Заказ готов (модель и авторизация агента выданы)', async () => {
        const deadline = Date.now() + 5 * 60000;
        let last = null;
        while (Date.now() < deadline) {
          last = await site('/api/orders/' + state.installationId + '/sync');
          if (last.body?.status === 'ready' || last.body?.status === 'active') break;
          await sleep(15000);
        }
        must(['ready', 'active'].includes(last?.body?.status), 'статус на сайте: ' + JSON.stringify(last?.body).slice(0, 200));
        const auths = remote.portal('GET', '/v1/pools/auths');
        const slot = (auths.body?.records || []).find((row) => row.installation_id === state.installationId);
        must(slot?.delivered_at, 'авторизация не доставлена: ' + JSON.stringify(slot || null));
        const c = await card();
        const files = remote.vm(c, 'H=/home/' + (c.seatUser || 'client') + '; stat -c "%a %U" $H/.config/cursor/auth.json; grep -c "^E2E_DUMMY_MODEL_KEY=" $H/.msb/.env').trim().split('\n');
        must(/^600 /.test(files[0] || ''), 'файл авторизации на VM: ' + files[0]);
        return 'статус ' + last.body.status + ', авторизация ' + slot.id + (slot.id === state.authId ? ' (заглушка)' : ' (НЕ заглушка!)') + ' на VM ' + files[0] + ', ключ модели ' + (files[1] === '1' ? 'есть' : 'нет');
      });
      const adminId = remote.adminTgId();
      await step('Владелец бота — Михаил (change_admin вместо нажатия ссылки)', async () => {
        const r = remote.crm('POST', '/api/portal/installations/' + state.installationId + '/actions', { type: 'change_admin', adminId });
        must(r.status === 200, 'change_admin ' + r.status + ' ' + JSON.stringify(r.body).slice(0, 200));
        return 'назначен';
      });
      await step('Бот на связи', async () => {
        await sleep(20000);
        const c = await card();
        const out = remote.vm(c, 'systemctl is-active msb-bot@default; journalctl -u msb-bot@default -n 40 --no-pager 2>/dev/null | grep -c -i -E "polling|запущен|started|bot @" || true').trim().split('\n');
        if (out[0] !== 'active' && state.tgWarning) return 'ПРЕДУПРЕЖДЕНИЕ: msb-bot@default ' + out[0] + ' — VM без связи с Telegram, не блокирует';
        must(out[0] === 'active', 'msb-bot@default: ' + out[0]);
        // getMe с ПК прогона: сеть до api.telegram.org рвётся (fetch failed) — 4 попытки; не вышло только из-за сети —
        // предупреждение (Telegram не блокирует тест), ответ ok:false — настоящая ошибка.
        let me = null;
        let netErr = '';
        for (let i = 1; i <= 4 && !me; i++) {
          try {
            me = await (await fetch('https://api.telegram.org/bot' + env.TG_TEST_BOT + '/getMe', { signal: AbortSignal.timeout(20000) })).json();
          } catch (err) {
            netErr = String(err?.cause?.code || err?.message || err);
            log('  getMe попытка ' + i + '/4: сеть — ' + netErr);
            if (i < 4) await sleep(5000);
          }
        }
        if (!me) {
          warn('getme_telegram_unreachable', 'getMe с ПК прогона не прошёл по сети: ' + netErr);
          return 'ПРЕДУПРЕЖДЕНИЕ: msb-bot@default active, getMe с ПК прогона не прошёл по сети (' + netErr + ') — не блокирует';
        }
        must(me.ok, 'getMe не прошёл');
        state.botUsername = me.result.username;
        return 'msb-bot@default active, @' + me.result.username;
      });
      await step('Приветствие Михаилу от бота клиента', async () => {
        const text = '✅ e2e ' + runId + ': бот клиента (тариф ' + opts.tariff + ') установлен и работает на VM ' + (state.card?.host || '') + '. Тестовые данные сейчас будут удалены.';
        // С этого ПК POST на api.telegram.org часто рвётся (ECONNRESET/ETIMEDOUT): 4 попытки с паузой.
        // Если не вышло только из-за сети — предупреждение, шаг засчитан (решение владельца: Telegram не блокирует тест).
        // Ответ Telegram с ok:false (4xx и т.п.) — настоящая ошибка, прогон падает.
        const attempts = 4;
        let netErr = '';
        for (let i = 1; i <= attempts; i++) {
          let res, body;
          try {
            res = await fetch('https://api.telegram.org/bot' + env.TG_TEST_BOT + '/sendMessage', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: adminId, text }), signal: AbortSignal.timeout(20000) });
            body = await res.json().catch(() => null);
          } catch (err) {
            netErr = String(err?.cause?.code || err?.message || err);
            log('  попытка ' + i + '/' + attempts + ': сеть — ' + netErr);
            if (i < attempts) await sleep(3000 * i);
            continue;
          }
          if (res.status >= 500) {
            netErr = 'HTTP ' + res.status;
            log('  попытка ' + i + '/' + attempts + ': ' + netErr);
            if (i < attempts) await sleep(3000 * i);
            continue;
          }
          must(body && body.ok, 'sendMessage: ' + (body?.description || 'HTTP ' + res.status));
          return 'доставлено' + (i > 1 ? ' с попытки ' + i : '');
        }
        warn('greeting_telegram_unreachable', 'приветствие Михаилу не отправлено: нет связи с api.telegram.org с ПК прогона (' + attempts + ' попытки, ' + netErr + ')');
        return 'ПРЕДУПРЕЖДЕНИЕ: не доставлено, нет связи с Telegram (не блокирует)';
      });
    } catch (err) {
      failed = err;
    }
  }

  // ---------- Очистка: всегда ----------
  const cleanup = [];
  async function clean(name, fn) {
    try { const d = await fn(); cleanup.push({ name, ok: true, detail: d ? redact(String(d)).slice(0, 300) : '' }); log('🧹 ' + name + (d ? ': ' + d : '')); }
    catch (err) { cleanup.push({ name, ok: false, detail: redact(String(err?.message || err)).slice(0, 300) }); log('🧹✖ ' + name + ': ' + (err?.message || err)); }
  }
  if (state.installationId) {
    await clean('Сервер удалён через Портал (server_delete)', async () => {
      const c = await card().catch(() => null);
      if (!c?.providerServerId) return 'сервера нет';
      if (c.status === 'deleted') return 'уже удалён';
      const r = remote.crm('POST', '/api/portal/installations/' + state.installationId + '/actions', { type: 'server_delete', confirm: true });
      must(r.status === 200, 'server_delete ' + r.status + ' ' + JSON.stringify(r.body).slice(0, 200));
      await waitFor('удаление', (x) => (x.status === 'deleted' ? true : false), 8 * 60000, 10000);
      return 'deleted';
    });
  }
  let vmDeleted = state.vmId ? false : null;
  if (state.vmId) {
    await clean('VM ' + state.vmId + ' нет в NetAngels (проверка API)', async () => {
      let vm = await na.vm(state.vmId);
      if (!gone(vm)) {
        log('VM ещё есть (' + vm.state + '), удаляю напрямую через API NetAngels');
        await na.remove(state.vmId);
      }
      const deadline = Date.now() + 5 * 60000;
      while (!gone(vm) && Date.now() < deadline) { await sleep(10000); vm = await na.vm(state.vmId); }
      must(gone(vm), 'VM всё ещё существует: ' + vm?.state);
      vmDeleted = true;
      return vm === null ? '404 — удалена' : 'состояние ' + vm.state;
    });
  }
  await clean('Авторизации: заглушка убрана, чужие не заняты', async () => {
    const r = remote.portal('GET', '/v1/pools/auths');
    const rows = r.body?.records || [];
    const out = [];
    for (const row of rows.filter((x) => x.installation_id === state.installationId && state.installationId)) {
      remote.portal('POST', '/v1/pools/auths/release', { id: row.id, force: true });
      out.push('освобождена ' + row.id);
    }
    const dummy = rows.find((x) => x.id === state.authId) || rows.find((x) => x.label === 'e2e-' + runId);
    if (dummy) {
      if (dummy.status !== 'available') remote.portal('POST', '/v1/pools/auths/release', { id: dummy.id, force: true });
      const rm = remote.portal('POST', '/v1/pools/auths/remove', { id: dummy.id });
      must(rm.status === 200, 'remove ' + rm.status);
      out.push('заглушка ' + dummy.id + ' убрана');
    }
    return out.join(', ') || 'нечего';
  });
  await clean('Пул моделей: заглушка снята', async () => {
    if (state.installationId) remote.portal('POST', '/v1/pools/release', { kind: 'models', installation_id: state.installationId });
    const list = remote.portal('GET', '/v1/pools/models');
    const dummy = (list.body?.records || []).find((x) => x.id === state.modelId || x.label === 'e2e-' + runId);
    if (!dummy) return 'нечего';
    const rm = remote.portal('POST', '/v1/pools/remove', { kind: 'models', id: dummy.id });
    must(rm.status === 200, 'remove ' + rm.status + ' ' + JSON.stringify(rm.body));
    return 'убрана ' + dummy.id;
  });
  if (state.installationId) {
    await clean('Установка Портала перенесена в e2e-trash', async () => {
      const r = remote.portal('POST', '/v1/e2e/purge', { installation_id: state.installationId });
      if (r.status === 409 && r.body?.error === 'not_test_data') return 'установки нет в Портале';
      must(r.status === 200, 'purge ' + r.status + ' ' + JSON.stringify(r.body));
      return r.body.moved.join(', ');
    });
    await clean('Заказ и персона удалены из CRM', async () => {
      const r = remote.crm('POST', '/api/portal/installations/' + state.installationId + '/purge-test', {});
      if (r.status === 404) return 'нет в CRM';
      must(r.status === 200, 'purge-test ' + r.status + ' ' + JSON.stringify(r.body));
      return 'установка, ' + r.body.requests + ' заявка, персона ' + (r.body.customer ? 'удалена' : 'оставлена');
    });
  }

  try { remote.bash('docker exec clientdesk-app-1 rm -f /tmp/e2e-crm-session.json'); } catch { /* сессия истечёт сама */ }
  const ok = !failed && steps.length > 0 && steps.every((x) => x.ok) && cleanup.every((x) => x.ok);
  const record = {
    run: opts.cleanupOnly ? 'cleanup-' + runId : runId,
    at: new Date(started).toISOString(),
    tariff: opts.tariff,
    ok,
    minutes: Math.round((Date.now() - started) / 6000) / 10,
    installation: state.installationId || null,
    vm: state.vmId ? { id: state.vmId, tariff: state.vmTariff, deleted: vmDeleted } : null,
    failed_step: steps.find((x) => !x.ok)?.name || null,
    warnings,
    steps,
    cleanup,
  };
  fs.appendFileSync(HISTORY, JSON.stringify(record) + '\n');
  log((ok ? 'ИТОГ: прошёл' : 'ИТОГ: НЕ прошёл') + ' за ' + record.minutes + ' мин' + (warnings.length ? ' (предупреждения: ' + warnings.map((x) => x.code).join(', ') + ')' : '') + (record.failed_step ? ', упал шаг «' + record.failed_step + '»' : '') + (vmDeleted === false ? ' — VM НЕ УДАЛЕНА, проверь вручную!' : ''));
  if (opts.commit) {
    try {
      execFileSync('git', ['-C', REPO, 'add', path.relative(REPO, HISTORY)]);
      execFileSync('git', ['-C', REPO, 'commit', '-q', '-m', 'e2e: ' + record.run + ' ' + opts.tariff + ' — ' + (ok ? 'прошёл' : 'не прошёл') + (record.failed_step ? ' (' + record.failed_step + ')' : ''), '--', path.relative(REPO, HISTORY)]);
    } catch (err) { log('commit истории не удался: ' + String(err.message).slice(0, 200)); }
  }
  return ok ? 0 : 1;
}

if (import.meta.url === 'file://' + process.argv[1]) {
  main().then((code) => process.exit(code), (err) => { console.error('Ошибка: ' + (err?.message || err)); process.exit(2); });
}
