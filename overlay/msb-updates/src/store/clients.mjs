import path from 'node:path';
import fsp from 'node:fs/promises';
import { storePaths } from './paths.mjs';
import { seatAccount } from '../ssh/seat.mjs';
import { ensureDir, id, nowIso, readJson, writeJsonAtomic } from '../util.mjs';

const BOT_TOKEN_KEYS = new Set(['bot_token', 'botToken', 'BOT_TOKEN']);

export function isTelegramBotToken(value) {
  return /^\d+:[A-Za-z0-9_-]{20,}$/.test(String(value || '').trim());
}

export function createClientStore(dataDir, hooks = {}) {
  const p = storePaths(dataDir);

  async function init() {
    await ensureDir(p.clients);
    await ensureDir(p.installations);
  }

  function clientPath(tgUserId) {
    return path.join(p.clients, `${Number(tgUserId)}.json`);
  }

  function installationPath(installationId) {
    return path.join(p.installations, `${installationId}.json`);
  }

  async function getClient(tgUserId) {
    return readJson(clientPath(tgUserId), null);
  }

  async function emit(kind, rec) {
    if (!hooks.onWrite) return;
    await hooks.onWrite(kind, rec).catch(() => {});
  }

  async function saveClient(client) {
    client.updated_at = nowIso();
    await writeJsonAtomic(clientPath(client.tg_user_id), client);
    await emit('client', {
      tg_user_id: client.tg_user_id,
      username: client.username || null,
      name: client.name || null,
    });
    return client;
  }

  async function upsertFromTelegram(from) {
    await init();
    const tgUserId = Number(from.id);
    let client = await getClient(tgUserId);
    const name = [from.first_name, from.last_name].filter(Boolean).join(' ') || null;
    if (!client) {
      client = {
        tg_user_id: tgUserId,
        username: from.username || null,
        name,
        created_at: nowIso(),
        updated_at: nowIso(),
        platform_accounts: [],
      };
    } else {
      client.username = from.username || client.username || null;
      client.name = name || client.name || null;
    }
    return saveClient(client);
  }

  async function savePlatformToken(tgUserId, { provider, token }) {
    const raw = String(token || '').trim();
    if (!raw || /\s/.test(raw)) throw Object.assign(new Error('bad platform token'), { code: 'bad_platform_token' });
    if (isTelegramBotToken(raw)) {
      throw Object.assign(new Error('telegram bot token is not a platform token'), { code: 'bot_token_refused' });
    }
    const client = await getClient(tgUserId);
    if (!client) throw Object.assign(new Error('unknown client'), { code: 'unknown_client' });
    const existing = (client.platform_accounts || []).find((item) => item.provider === provider && item.token === raw);
    if (existing) return existing;
    const account = {
      id: id('acct'),
      provider,
      token: raw,
      created_at: nowIso(),
    };
    client.platform_accounts = [...(client.platform_accounts || []), account];
    await saveClient(client);
    return account;
  }

  async function getPlatformAccount(tgUserId, accountId) {
    const client = await getClient(tgUserId);
    if (!client) return null;
    return (client.platform_accounts || []).find((item) => item.id === accountId) || null;
  }

  async function findPlatformAccount(accountId) {
    if (!accountId) return null;
    await init();
    const { readdir } = await import('node:fs/promises');
    const names = await readdir(p.clients);
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const client = await readJson(path.join(p.clients, name), null);
      const found = (client?.platform_accounts || []).find((item) => item.id === accountId);
      if (found) return found;
    }
    return null;
  }

  function assertNoBotToken(input) {
    for (const key of Object.keys(input || {})) {
      if (BOT_TOKEN_KEYS.has(key)) {
        throw Object.assign(new Error('bot token must not be stored'), { code: 'bot_token_refused' });
      }
    }
  }

  function hostKey(host) {
    return String(host || '').trim().toLowerCase();
  }

  async function findByHost(host, ownerId) {
    const key = hostKey(host);
    if (!key) return null;
    const owner = Number(ownerId);
    const matches = (await listInstallations()).filter((rec) => hostKey(rec.host) === key);
    const mine = Number.isSafeInteger(owner) && owner > 0
      ? matches.filter((rec) => Number(rec.owner_tg_user_id) === owner)
      : matches;
    mine.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    return mine[0] || null;
  }

  async function ensureInstallation(input) {
    await init();
    const installationId = String(input.id || '');
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(installationId)) {
      throw Object.assign(new Error('bad_installation'), { code: 'bad_installation' });
    }
    const existing = await getInstallation(installationId);
    if (existing) return existing;
    assertNoBotToken(input);
    const owner = Number(input.owner_tg_user_id);
    const rec = {
      id: installationId,
      owner_tg_user_id: Number.isSafeInteger(owner) && owner > 0 ? owner : null,
      owner_username: input.owner_username || null,
      owner_name: input.owner_name || null,
      origin: input.origin || 'site',
      provider: input.provider || null,
      provider_server_id: input.provider_server_id || null,
      platform_account_id: input.platform_account_id || null,
      name: input.name || null,
      host: input.host || null,
      port: input.port || 22,
      ssh_user: input.ssh_user || 'root',
      seat_user: null,
      admin_user: 'msb-admin',
      admin_key_installed: false,
      bot_installed: false,
      status: input.status || 'paid',
      error: null,
      tariff_id: input.tariff_id || '',
      provision_started: false,
      setup_job_id: null,
      bot_job_id: null,
      pool_server_id: null,
      pool_model_id: null,
      created_at: nowIso(),
      updated_at: nowIso(),
    };
    await saveInstallation(rec);
    return rec;
  }

  async function createInstallation(input) {
    await init();
    assertNoBotToken(input);
    const known = input.host && input.shared !== true
      ? await findByHost(input.host, input.owner_tg_user_id)
      : null;
    if (known) {
      const patch = { error: null };
      if (input.port) patch.port = input.port;
      if (input.ssh_user) patch.ssh_user = input.ssh_user;
      if (input.status) patch.status = input.status;
      const owner = Number(input.owner_tg_user_id);
      if (Number.isSafeInteger(owner) && owner > 0) patch.owner_tg_user_id = owner;
      if (input.owner_username) patch.owner_username = input.owner_username;
      if (input.owner_name) patch.owner_name = input.owner_name;
      if (input.provider) patch.provider = input.provider;
      if (input.provider_server_id) patch.provider_server_id = input.provider_server_id;
      if (input.platform_account_id) patch.platform_account_id = input.platform_account_id;
      if (input.name) patch.name = input.name;
      const saved = await updateInstallation(known.id, patch);
      return { ...saved, reused: true };
    }
    const rec = {
      id: id('srv'),
      owner_tg_user_id: Number(input.owner_tg_user_id),
      owner_username: input.owner_username || null,
      owner_name: input.owner_name || null,
      origin: input.origin,
      provider: input.provider || null,
      provider_server_id: input.provider_server_id || null,
      platform_account_id: input.platform_account_id || null,
      name: input.name || null,
      host: input.host || null,
      port: input.port || 22,
      ssh_user: input.ssh_user || 'root',
      seat_user: null,
      admin_user: 'msb-admin',
      admin_key_installed: false,
      status: input.status || 'creating',
      error: null,
      created_at: nowIso(),
      updated_at: nowIso(),
    };
    if (input.shared === true) rec.seat_user = seatAccount(rec.id).user;
    await saveInstallation(rec);
    return rec;
  }

  async function getInstallation(installationId) {
    return readJson(installationPath(installationId), null);
  }

  async function saveInstallation(rec) {
    assertNoBotToken(rec);
    rec.updated_at = nowIso();
    await writeJsonAtomic(installationPath(rec.id), rec);
    await emit('installation', rec);
    return rec;
  }

  async function removeInstallation(installationId) {
    await fsp.rm(installationPath(installationId), { force: true });
  }

  function memberIds(ids) {
    return [...new Set((Array.isArray(ids) ? ids : []).map((item) => String(item || '').trim()).filter(Boolean))];
  }

  async function setClientMembers(tgUserId, ids) {
    const client = await getClient(tgUserId);
    if (!client) return null;
    client.crm_user_ids = memberIds(ids);
    return saveClient(client);
  }

  async function updateInstallation(installationId, patch) {
    const rec = await getInstallation(installationId);
    if (!rec) return null;
    assertNoBotToken(patch);
    Object.assign(rec, patch);
    return saveInstallation(rec);
  }

  async function listClients() {
    await init();
    const { readdir } = await import('node:fs/promises');
    const names = await readdir(p.clients);
    const all = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const rec = await readJson(path.join(p.clients, name), null);
      if (!rec) continue;
      all.push({
        tg_user_id: rec.tg_user_id,
        username: rec.username || null,
        name: rec.name || null,
        crm_user_ids: Array.isArray(rec.crm_user_ids) ? rec.crm_user_ids : [],
      });
    }
    all.sort((a, b) => Number(a.tg_user_id) - Number(b.tg_user_id));
    return all;
  }

  async function listInstallations() {
    await init();
    const { readdir } = await import('node:fs/promises');
    const names = await readdir(p.installations);
    const all = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const rec = await readJson(path.join(p.installations, name), null);
      if (rec) all.push(rec);
    }
    all.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    return all;
  }

  return {
    init,
    upsertFromTelegram,
    savePlatformToken,
    getPlatformAccount,
    findPlatformAccount,
    createInstallation,
    ensureInstallation,
    findByHost,
    removeInstallation,
    getClient,
    setClientMembers,
    getInstallation,
    saveInstallation,
    updateInstallation,
    listClients,
    listInstallations,
  };
}

export function ownerLabel(rec) {
  const parts = [rec.owner_name, rec.owner_username ? `@${rec.owner_username}` : '', rec.owner_tg_user_id];
  return parts.filter(Boolean).join(' ');
}

export function publicInstallation(rec) {
  if (!rec) return null;
  return {
    id: rec.id,
    owner_tg_user_id: rec.owner_tg_user_id,
    owner_username: rec.owner_username,
    owner_name: rec.owner_name,
    origin: rec.origin,
    provider: rec.provider,
    provider_server_id: rec.provider_server_id,
    name: rec.name,
    host: rec.host,
    port: rec.port,
    ssh_user: rec.ssh_user,
    admin_user: rec.admin_user,
    admin_key_installed: rec.admin_key_installed,
    status: rec.status,
    error: rec.error,
    created_at: rec.created_at,
  };
}
