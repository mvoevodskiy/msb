#!/usr/bin/env node
// Ссылки-приглашения для клиентов, оплативших вне сайта: человек открывает ссылку и сразу попадает в анкету.
// Окружение: CRM_URL (адрес CRM, например https://crm.aide.win), CRM_EMAIL, CRM_PASSWORD; необязательно CRM_ORIGIN.
// Пароль в аргументы не передаётся. Токен ссылки виден только при создании. Проверка: tests/invite-cli.test.mjs.

const HELP = 'Ссылки-приглашения (CRM Портала)\n\n'
  + 'node bin/invite.mjs new --tariff start|full|max [--note TEXT] [--ref r-КОД] [--days N]\n'
  + '  Создаёт пустую персону «Приглашение: TEXT» и печатает ссылку. Действует N суток до первого открытия (по умолчанию 14),\n'
  + '  после открытия на анкету даётся 48 часов. --ref — код сервера из bin/ref-link.mjs в Портале.\n'
  + 'node bin/invite.mjs list                 Состояния ссылок: open, filling, completed, expired, form_expired, revoked.\n'
  + 'node bin/invite.mjs revoke --id N        Отозвать ссылку, пока анкета не заполнена.\n';

export function parseArgs(argv) {
  const [command = 'help', ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i += 1) {
    const item = rest[i];
    if (!item.startsWith('--')) throw new Error('лишний аргумент: ' + item);
    const value = rest[i + 1];
    if (item === '--help') { flags.help = true; continue; }
    if (value === undefined || value.startsWith('--')) throw new Error('нет значения у ' + item);
    flags[item.slice(2)] = value;
    i += 1;
  }
  return { command, flags };
}

async function session(env) {
  const base = String(env.CRM_URL || '').replace(/\/+$/, '');
  if (!base || !env.CRM_EMAIL || !env.CRM_PASSWORD) throw new Error('нужны CRM_URL, CRM_EMAIL и CRM_PASSWORD');
  const origin = env.CRM_ORIGIN || new URL(base).origin;
  const doFetch = env.fetchImpl || fetch;
  const login = await doFetch(base + '/api/auth/login', {
    method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ email: env.CRM_EMAIL, password: env.CRM_PASSWORD }),
  });
  if (!login.ok) throw new Error('вход в CRM не удался (' + login.status + ')');
  const cookie = String(login.headers.get('set-cookie') || '').split(';')[0];
  const { csrfToken } = await login.json();
  return async (method, url, body) => {
    const response = await doFetch(base + url, {
      method, headers: { origin, cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error('CRM ' + response.status + ': ' + (json.error || json.message || 'ошибка'));
    return json;
  };
}

export async function main(argv = process.argv.slice(2), env = process.env, out = console.log) {
  const { command, flags } = parseArgs(argv);
  if (command === 'help' || command === '--help' || flags.help) { out(HELP); return 0; }
  const call = await session(env);
  if (command === 'new') {
    if (!flags.tariff) throw new Error('нужен --tariff start|full|max');
    const made = await call('POST', '/api/portal/invites', {
      tariffId: flags.tariff, note: flags.note || '', ...(flags.ref ? { ref: flags.ref } : {}), ...(flags.days ? { days: Number(flags.days) } : {}),
    });
    out('приглашение ' + made.inviteId + '\tустановка ' + made.installationId + '\tтариф ' + made.tariffId + (made.reserved ? '\tс кодом сервера' : '') + '\tдо ' + made.expiresAt);
    out(made.url || ('SITE_PUBLIC_URL в CRM не задан, добавь к адресу сайта путь: ' + made.path));
    return 0;
  }
  if (command === 'list') {
    const { invites } = await call('GET', '/api/portal/invites');
    out('id\tсостояние\tтариф\tсервер\tзаметка\tустановка\tдействует до');
    for (const row of invites) out([row.id, row.state, row.tariffId, row.reserved ? 'да' : '-', row.note || '-', row.installationId, row.expiresAt].join('\t'));
    return 0;
  }
  if (command === 'revoke') {
    if (!flags.id) throw new Error('нужен --id');
    await call('POST', '/api/portal/invites/' + encodeURIComponent(flags.id) + '/revoke');
    out('отозвано: ' + flags.id);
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

