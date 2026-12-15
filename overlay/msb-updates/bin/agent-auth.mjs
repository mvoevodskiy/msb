#!/usr/bin/env node
// Хранилище авторизаций агентов на Портале: вход под отдельным HOME, загрузка, состояние, бронь серверов.
// Секреты не печатает: только id, агент, метка, состояние. Токен Портала — из окружения.
// Проверка: tests/agent-auth-cli.test.mjs.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGENT_AUTH, agentOf, cleanFiles } from '../src/pools/agent-auth.mjs';

const HELP = 'Хранилище авторизаций агентов (Портал msb-updates)\n\n'
  + 'Использование: node bin/agent-auth.mjs <команда> [флаги]\n\n'
  + 'Команды:\n'
  + '  login   --agent cursor|grok|codex|claude [--label TEXT] [--out DIR]\n'
  + '          Вход агента под временным HOME. Без --out каталог уходит на Портал, с --out — сохраняется в DIR.\n'
  + '  import  --agent NAME --home DIR [--label TEXT]   Загрузить уже готовый HOME входа (например, из --out).\n'
  + '  status                                           Сводка пулов и хранилища авторизаций.\n'
  + '  list                                             Каталоги авторизаций: id, агент, метка, состояние, установка.\n'
  + '  release --id AUTH_ID [--force]                   dirty → available; assigned только с --force.\n'
  + '  remove  --id AUTH_ID                             Убрать каталог (на Портале переносится в auths-removed/).\n'
  + '  reserve --server POOL_ID --for KEY               Забронировать сервер пула: installation:<id>, email:<адрес>, tg:<chat>, tag:<метка>.\n'
  + '  unreserve --server POOL_ID                       Снять бронь.\n'
  + '  servers                                          Серверы пула с бронями.\n'
  + '  tag     --installation ID --tag WORD             Метка установки для брони tag:<WORD> (пусто — снять).\n\n'
  + 'Окружение: PORTAL_URL (адрес Портала, например https://service.aide.win), PORTAL_SERVICE_TOKEN.\n'
  + 'Пример: PORTAL_URL=... PORTAL_SERVICE_TOKEN=... node bin/agent-auth.mjs login --agent cursor --label acc1\n';

export function parseArgs(argv) {
  const [command = 'help', ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i += 1) {
    const item = rest[i];
    if (!item.startsWith('--')) throw new Error('лишний аргумент: ' + item);
    const key = item.slice(2);
    if (key === 'force' || key === 'help') { flags[key] = true; continue; }
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error('нет значения у --' + key);
    flags[key] = value;
    i += 1;
  }
  return { command, flags };
}

/** Файлы учётных данных агента из HOME входа: [{path, content_b64}]. */
export function collectFiles(agent, home) {
  const out = [];
  for (const rel of AGENT_AUTH[agent].files) {
    const file = path.join(home, rel);
    if (fs.existsSync(file) && fs.statSync(file).isFile()) out.push({ path: rel, content_b64: fs.readFileSync(file).toString('base64') });
  }
  return cleanFiles(agent, out);
}

/** Копия файлов входа в DIR с правами 0700/0600. */
export function saveFiles(dir, files) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  for (const file of files) {
    const target = path.join(dir, file.path);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.writeFileSync(target, Buffer.from(file.content_b64, 'base64'), { mode: 0o600 });
    fs.chmodSync(target, 0o600);
  }
}

function portal(env = process.env) {
  const base = String(env.PORTAL_URL || '').replace(/\/+$/, '');
  const token = String(env.PORTAL_SERVICE_TOKEN || '');
  if (!base || !token) throw new Error('нужны PORTAL_URL и PORTAL_SERVICE_TOKEN');
  return async (method, url, body) => {
    const response = await fetch(base + url, {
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

function runLogin(agent, home) {
  const env = { ...process.env, HOME: home, NO_OPEN_BROWSER: '1', BROWSER: 'echo' };
  delete env.CURSOR_API_KEY;
  delete env.XAI_API_KEY;
  delete env.OPENAI_API_KEY;
  delete env.ANTHROPIC_API_KEY;
  delete env.CLAUDE_CODE_OAUTH_TOKEN;
  delete env.CODEX_HOME;
  delete env.GROK_HOME;
  delete env.XDG_CONFIG_HOME;
  if (agent === 'claude') console.log('Откроется Claude Code: выполни /login, после входа /exit.');
  for (const [bin, ...args] of AGENT_AUTH[agent].login) {
    const result = spawnSync(bin, args, { env, stdio: 'inherit', cwd: home });
    if (result.error?.code === 'ENOENT') continue;
    return result.status === 0 || agent === 'claude';
  }
  throw new Error('CLI агента ' + agent + ' не найден в PATH');
}

function line(row) {
  return [row.id, row.agent, row.status, row.label || '-', row.installation_id || '-', row.host || '-', row.error || ''].join('\t');
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const { command, flags } = parseArgs(argv);
  if (command === 'help' || command === '--help' || flags.help) { console.log(HELP); return 0; }
  if (command === 'login') {
    const agent = agentOf(flags.agent);
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'msb-agent-login-'));
    fs.chmodSync(home, 0o700);
    try {
      if (!runLogin(agent, home)) throw new Error('вход ' + agent + ' не завершён');
      const files = collectFiles(agent, home);
      if (flags.out) {
        saveFiles(path.resolve(flags.out), files);
        console.log('Сохранено в ' + path.resolve(flags.out) + ' (0700). Загрузка: import --agent ' + agent + ' --home ' + path.resolve(flags.out));
        return 0;
      }
      const added = await portal(env)('POST', '/v1/pools/auths', { agent, label: flags.label || '', files });
      console.log('Добавлено: ' + line(added));
      return 0;
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }
  if (command === 'import') {
    const agent = agentOf(flags.agent);
    if (!flags.home) throw new Error('нужен --home');
    const files = collectFiles(agent, path.resolve(flags.home));
    const added = await portal(env)('POST', '/v1/pools/auths', { agent, label: flags.label || '', files });
    console.log('Добавлено: ' + line(added));
    return 0;
  }
  const call = portal(env);
  if (command === 'status') {
    const summary = await call('GET', '/v1/pools');
    const auths = summary.auths || {};
    console.log('Авторизации агентов:');
    if (!Object.keys(auths).length) console.log('  пусто');
    for (const [agent, row] of Object.entries(auths)) {
      console.log('  ' + agent + ': свободно ' + row.available + ', выдано ' + row.assigned + ', dirty ' + row.dirty + ', всего ' + row.total);
    }
    const s = summary.servers || {};
    console.log('Серверы пула: свободно ' + (s.free || 0) + ', забронировано свободных ' + (s.reserved_free || 0) + ', занято ' + (s.held || 0));
    const p = summary.platform || {};
    console.log('Площадка: ' + (p.enabled ? p.provider + ' (' + p.mode + ', источник ' + p.source + ')' : 'выключена'));
    return 0;
  }
  if (command === 'list') {
    const { records } = await call('GET', '/v1/pools/auths');
    console.log('id\tагент\tсостояние\tметка\tустановка\tсервер\tошибка');
    for (const row of records) console.log(line(row));
    return 0;
  }
  if (command === 'release' || command === 'remove') {
    if (!flags.id) throw new Error('нужен --id');
    const row = await call('POST', '/v1/pools/auths/' + command, { id: flags.id, force: flags.force === true });
    console.log(command === 'remove' ? 'Убрано: ' + row.id : 'Свободно: ' + line(row));
    return 0;
  }
  if (command === 'reserve' || command === 'unreserve') {
    if (!flags.server) throw new Error('нужен --server');
    if (command === 'reserve' && !flags.for) throw new Error('нужен --for');
    const row = await call('POST', '/v1/pools/servers/reserve', { id: flags.server, reserved_for: command === 'reserve' ? flags.for : null });
    console.log(row.id + '\t' + row.host + '\t' + (row.reserved_for || 'без брони'));
    return 0;
  }
  if (command === 'servers') {
    const { records } = await call('GET', '/v1/pools/servers');
    console.log('id\thost\tсостояние\tбронь\tустановка\tметка');
    for (const row of records) console.log([row.id, row.host, row.status, row.reserved_for || '-', row.installation_id || '-', row.label || '-'].join('\t'));
    return 0;
  }
  if (command === 'tag') {
    if (!flags.installation) throw new Error('нужен --installation');
    const row = await call('POST', '/v1/pools/tag', { installation_id: flags.installation, tag: flags.tag || null });
    console.log(row.installation_id + '\t' + (row.reserve_tag || 'без метки'));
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
