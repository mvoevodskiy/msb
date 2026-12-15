#!/usr/bin/env node
// Одноразовая ссылка клиента на твой заранее созданный сервер пула «Максимума».
// Код r-… ложится на сервер как tag:<код>. Сайт превращает ?ref= в cookie на 1 сутки, заказ приносит код на Портал,
// Портал отдаёт этому заказу именно этот сервер. Занятый сервер делает код мёртвым; возврат денег код снимает.
// Окружение: PORTAL_URL, PORTAL_SERVICE_TOKEN, необязательно SITE_URL (по умолчанию https://aide.win).
// Проверка: tests/ref-link.test.mjs.

import { parseArgs } from './agent-auth.mjs';
import { newRefCode } from '../src/pools/ref.mjs';

const HELP = 'Ссылка с кодом брони сервера\n\n'
  + 'node bin/ref-link.mjs new --server POOL_ID [--site URL] [--plan max] [--lang ru] [--force]\n'
  + '  Без --force берётся только свободный сервер без другой брони. Печатает ссылку для клиента.\n'
  + 'node bin/ref-link.mjs drop --server POOL_ID    Снять бронь (код перестаёт работать).\n'
  + 'node bin/ref-link.mjs list                     Серверы пула с бронями.\n';

/** Ссылка клиента: параметр ref сайт превращает в cookie и убирает из адреса. */
export function refLink({ site, code, plan = 'max', lang = '' }) {
  const url = new URL('/', site);
  url.searchParams.set('ref', code);
  url.searchParams.set('plan', plan || 'max');
  if (lang) url.searchParams.set('lang', lang);
  return url.href;
}

function portal(env) {
  const base = String(env.PORTAL_URL || '').replace(/\/+$/, '');
  const token = String(env.PORTAL_SERVICE_TOKEN || '');
  if (!base || !token) throw new Error('нужны PORTAL_URL и PORTAL_SERVICE_TOKEN');
  return async (method, url, body) => {
    const response = await (env.fetchImpl || fetch)(base + url, {
      method,
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    if (!response.ok) throw new Error('Портал ' + response.status + ': ' + (json?.error || 'ошибка'));
    return json;
  };
}

export async function main(argv = process.argv.slice(2), env = process.env, out = console.log) {
  const { command, flags } = parseArgs(argv);
  if (command === 'help' || command === '--help' || flags.help) { out(HELP); return 0; }
  const call = portal(env);
  if (command === 'list') {
    const { records } = await call('GET', '/v1/pools/servers');
    out('id\thost\tсостояние\tбронь\tустановка');
    for (const row of records) out([row.id, row.host, row.status, row.reserved_for || '-', row.installation_id || '-'].join('\t'));
    return 0;
  }
  if (command === 'drop') {
    if (!flags.server) throw new Error('нужен --server');
    const row = await call('POST', '/v1/pools/servers/reserve', { id: flags.server, reserved_for: null });
    out(row.id + '\t' + row.host + '\tбез брони');
    return 0;
  }
  if (command === 'new') {
    if (!flags.server) throw new Error('нужен --server');
    const { records } = await call('GET', '/v1/pools/servers');
    const server = records.find((row) => row.id === flags.server);
    if (!server) throw new Error('сервер ' + flags.server + ' не найден в пуле');
    if (server.status !== 'free') throw new Error('сервер занят (' + server.status + '): код выдаётся только свободному серверу');
    if (server.reserved_for && flags.force !== true) throw new Error('на сервере уже есть бронь ' + server.reserved_for + ' (--force заменит её)');
    const code = newRefCode();
    await call('POST', '/v1/pools/servers/reserve', { id: server.id, reserved_for: 'tag:' + code });
    out(server.id + '\t' + server.host + '\ttag:' + code);
    out(refLink({ site: flags.site || env.SITE_URL || 'https://aide.win', code, plan: flags.plan, lang: flags.lang }));
    return 0;
  }
  throw new Error('неизвестная команда: ' + command + ' (см. --help)');
}

if (import.meta.url === 'file://' + process.argv[1]) {
  main().then((code) => process.exit(code), (err) => {
    console.error('Ошибка: ' + (err?.message || err));
    process.exit(1);
  });
}

