// Пулы наших серверов, доступов к модели и заранее созданных ботов, плюс площадка пула.
// Вход: каталог данных. Выход: одна занятая запись на установку либо пусто.
// Свободная запись помечается held и installation_id. Повтор того же заказа
// возвращает её же. Пустая полка ничего не отдаёт. Сама запись в пул не возвращается:
// бронь снимает release. Секреты (модель, бот, токен площадки) наружу из list/summary не выходят.
// Площадка: провайдер и токен хостера, на котором под заказ «Максимума» создаётся машина.
// mode replace — пул серверов не используется; fallback — сначала пул, потом площадка.
// Бронь сервера: reserved_for (installation:<id>, email:<адрес>, tg:<chat>, tag:<метка>) отдаёт
// сервер только заказу с тем же ключом, даже в режиме replace. Общий поток брони не видит.
// Проверка: tests/provision.test.mjs, tests/pools-reserve.test.mjs.

import path from 'node:path';
import { createHash } from 'node:crypto';
import { isTelegramBotToken } from '../store/clients.mjs';
import { id, nowIso, readJson, writeJsonAtomic } from '../util.mjs';
import { isRefCode } from './ref.mjs';

const FILES = { servers: 'servers.json', models: 'models.json', bots: 'bots.json' };
export const PLATFORM_PROVIDERS = new Set(['netangels', 'hetzner', 'digitalocean']);
export const PLATFORM_MODES = new Set(['replace', 'fallback']);

function coded(code, status = 400) {
  return Object.assign(new Error(code), { code, status });
}

function safeHost(value) {
  const host = String(value || '').trim();
  if (!host || host.length > 253 || /\s/.test(host) || !/^[A-Za-z0-9_.:-]+$/.test(host)) return '';
  return host;
}

/** Ключ брони сервера: kind:value в нижнем регистре; голое слово — tag:<слово>. null снимает бронь. */
export function cleanReserve(value) {
  if (value == null || value === '') return null;
  let text = String(value).trim().toLowerCase();
  if (!text) return null;
  if (!text.includes(':')) text = 'tag:' + text;
  if (!/^(installation|email|tg|tag):[^\s:][^\s]{0,199}$/.test(text)) throw coded('bad_reserve');
  return text;
}

function fingerprint(secret) {
  return createHash('sha256').update(String(secret)).digest('hex').slice(0, 12);
}

function cleanPlatform(input) {
  const provider = String(input?.provider || '').trim().toLowerCase();
  const token = String(input?.token || '').trim();
  const mode = PLATFORM_MODES.has(input?.mode) ? input.mode : 'replace';
  if (!provider && !token) return null;
  if (!PLATFORM_PROVIDERS.has(provider)) throw coded('bad_provider');
  if (!token || /\s/.test(token) || token.length > 4000) throw coded('bad_platform_token');
  if (isTelegramBotToken(token)) throw coded('bot_token_refused');
  return { provider, token, mode };
}

export function createPoolStore(dataDir, options = {}) {
  let tail = Promise.resolve();
  const platformFile = path.join(dataDir, 'pools', 'platform.json');
  const envPlatform = (() => {
    try { return cleanPlatform(options.envPlatform || {}); } catch { return null; }
  })();

  function locked(task) {
    const run = tail.then(task, task);
    tail = run.then(() => undefined, () => undefined);
    return run;
  }

  function fileOf(kind) {
    const name = FILES[kind];
    if (!name) throw coded('bad_pool');
    return path.join(dataDir, 'pools', name);
  }

  async function read(kind) {
    const rows = await readJson(fileOf(kind), []);
    return Array.isArray(rows) ? rows : [];
  }

  function publish(row) {
    if (!row) return null;
    const copy = { ...row };
    if (copy.secret) copy.fingerprint = fingerprint(copy.secret);
    delete copy.secret;
    return copy;
  }

  // keys — ключи брони заказа; general=false — без общих (незабронированных) записей.
  async function claim(kind, installationId, { keys = [], general = true } = {}) {
    const idText = String(installationId || '');
    if (!idText) throw coded('no_installation');
    const want = new Set((keys || []).map((key) => { try { return cleanReserve(key); } catch { return null; } }).filter(Boolean));
    return locked(async () => {
      const rows = await read(kind);
      const mine = rows.find((row) => row.status === 'held' && row.installation_id === idText);
      if (mine) return mine;
      const open = (row) => row.status === 'free' && !row.installation_id;
      const free = rows.find((row) => open(row) && row.reserved_for && want.has(row.reserved_for))
        || (general ? rows.find((row) => open(row) && !row.reserved_for) : null);
      if (!free) return null;
      free.status = 'held';
      free.installation_id = idText;
      free.held_at = nowIso();
      await writeJsonAtomic(fileOf(kind), rows);
      return free;
    });
  }

  async function storedPlatform() {
    const saved = await readJson(platformFile, null);
    if (saved?.provider && saved?.token) return saved;
    return envPlatform ? { ...envPlatform, source: 'env' } : null;
  }

  async function addRow(kind, row, duplicate) {
    return locked(async () => {
      const rows = await read(kind);
      if (rows.some(duplicate)) throw coded(`dup_${kind.slice(0, -1)}`, 409);
      rows.push(row);
      await writeJsonAtomic(fileOf(kind), rows);
      return publish(row);
    });
  }

  const store = {
    addServer(input) {
      const host = safeHost(input?.host);
      if (!host) throw coded('bad_host');
      const port = Number(input?.port) > 0 && Number(input.port) < 65536 ? Number(input.port) : 22;
      const user = String(input?.ssh_user || 'root').trim();
      if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(user)) throw coded('bad_user');
      const row = {
        id: id('pool'),
        host,
        port,
        ssh_user: user,
        provider: String(input.provider || 'pool'),
        provider_server_id: input.provider_server_id ? String(input.provider_server_id) : null,
        label: String(input.label || '').trim().slice(0, 120) || null,
        reserved_for: cleanReserve(input?.reserved_for),
        status: 'free',
        installation_id: null,
        held_at: null,
        added_at: nowIso(),
      };
      return addRow('servers', row, (item) => item.host.toLowerCase() === host.toLowerCase() && item.port === port);
    },

    addModel(input) {
      const secret = String(input?.secret || '').trim();
      const label = String(input?.label || '').trim();
      if (!secret || /\s/.test(secret) || !label) throw coded('bad_model');
      const envKey = String(input?.env_key || '').trim();
      if (envKey && !/^[A-Z][A-Z0-9_]{2,63}$/.test(envKey)) throw coded('bad_env_key');
      const row = {
        id: id('model'),
        provider: String(input.provider || '').trim(),
        env_key: envKey || null,
        label: label.slice(0, 120),
        secret,
        status: 'free',
        installation_id: null,
        held_at: null,
        added_at: nowIso(),
      };
      return addRow('models', row, (item) => item.secret === secret);
    },

    addBot(input) {
      const secret = String(input?.secret || '').trim();
      const label = String(input?.label || '').trim();
      if (!label || !isTelegramBotToken(secret)) throw coded('bad_bot');
      const username = String(input?.username || '').replace(/^@/, '').trim();
      if (username && !/^[A-Za-z0-9_]{5,64}$/.test(username)) throw coded('bad_username');
      const botId = secret.split(':')[0];
      const row = {
        id: id('botpool'),
        label: label.slice(0, 120),
        username: username || null,
        secret,
        status: 'free',
        installation_id: null,
        held_at: null,
        added_at: nowIso(),
      };
      return addRow('bots', row, (item) => item.secret === secret || String(item.secret).split(':')[0] === botId);
    },

    claimServer: (installationId, options) => claim('servers', installationId, options),

    /** Бронь сервера под клиента или её снятие (reserved_for: null). Занятый сервер бронь меняет, но не отдаётся. */
    reserveServer(recordId, reservedFor) {
      const idText = String(recordId || '');
      const reserve = cleanReserve(reservedFor);
      return locked(async () => {
        const rows = await read('servers');
        const row = rows.find((item) => item.id === idText);
        if (!row) throw coded('not_found', 404);
        row.reserved_for = reserve;
        await writeJsonAtomic(fileOf('servers'), rows);
        return publish(row);
      });
    },
    claimModel: (installationId) => claim('models', installationId),
    claimBot: (installationId) => claim('bots', installationId),

    release(kind, installationId) {
      const idText = String(installationId || '');
      return locked(async () => {
        const rows = await read(kind);
        const row = rows.find((item) => item.status === 'held' && item.installation_id === idText);
        if (!row) return { released: false };
        row.status = 'free';
        row.installation_id = null;
        row.held_at = null;
        // Одноразовый код ссылки с сайта потрачен: после возврата денег по нему сервер больше не отдаётся.
        let codeDropped = false;
        if (kind === 'servers' && isRefCode(String(row.reserved_for || '').replace(/^tag:/, ''))) {
          delete row.reserved_for;
          codeDropped = true;
        }
        await writeJsonAtomic(fileOf(kind), rows);
        return { released: true, id: row.id, ...(codeDropped ? { code_dropped: true } : {}) };
      });
    },

    /** Удаляет только свободную запись. Занятую сначала снимает release. */
    remove(kind, recordId) {
      const idText = String(recordId || '');
      return locked(async () => {
        const rows = await read(kind);
        const index = rows.findIndex((item) => item.id === idText);
        if (index < 0) throw coded('not_found', 404);
        if (rows[index].status !== 'free') throw coded('not_free', 409);
        rows.splice(index, 1);
        await writeJsonAtomic(fileOf(kind), rows);
        return { removed: true, id: idText };
      });
    },

    async list(kind) {
      const rows = await read(kind);
      return rows.map(publish);
    },

    /** Сводка: сколько свободно и занято, на каких установках. Без секретов. */
    async summary() {
      const out = {};
      for (const kind of Object.keys(FILES)) {
        const rows = await read(kind);
        out[kind] = {
          total: rows.length,
          free: rows.filter((row) => row.status === 'free' && !row.reserved_for).length,
          reserved_free: rows.filter((row) => row.status === 'free' && row.reserved_for).length,
          held: rows.filter((row) => row.status === 'held').length,
          holds: rows.filter((row) => row.status === 'held').map((row) => ({
            id: row.id, installation_id: row.installation_id, held_at: row.held_at || null,
            label: row.label || row.host || row.username || null,
            ...(row.reserved_for ? { reserved_for: row.reserved_for } : {}),
          })),
        };
      }
      out.platform = await store.platform();
      return out;
    },

    /** Публичный вид площадки: без токена. */
    async platform() {
      const saved = await storedPlatform();
      if (!saved) return { enabled: false, provider: null, mode: null, token_set: false, source: null };
      return {
        enabled: true,
        provider: saved.provider,
        mode: PLATFORM_MODES.has(saved.mode) ? saved.mode : 'replace',
        token_set: Boolean(saved.token),
        source: saved.source === 'env' ? 'env' : 'api',
        updated_at: saved.updated_at || null,
      };
    },

    /** Только для воркера: провайдер и токен площадки. */
    async platformSecret() {
      const saved = await storedPlatform();
      return saved ? { provider: saved.provider, token: saved.token } : null;
    },

    async setPlatform(input, verify = null) {
      const clean = cleanPlatform(input);
      if (!clean) throw coded('bad_platform_token');
      if (verify) await verify(clean);
      await locked(() => writeJsonAtomic(platformFile, { ...clean, updated_at: nowIso() }));
      return store.platform();
    },

    async clearPlatform() {
      await locked(() => writeJsonAtomic(platformFile, {}));
      return store.platform();
    },
  };
  return store;
}
