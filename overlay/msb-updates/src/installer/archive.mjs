// Архив установки и ручная проверка сервера у хостера.
// Архив — мягкое скрытие: archived_at/archived_by/archive_reason в JSON установки, ничего не удаляется.
// Предусловия проверяются здесь (на сервере Портала), а не только в CRM. Проверка: tests/installation-archive.test.mjs.

import { getNetangelsServer } from '../hoster/netangels.mjs';
import { getHetznerServer } from '../hoster/hetzner.mjs';
import { getDigitalOceanServer } from '../hoster/digitalocean.mjs';
import { POOL_PLATFORM_ACCOUNT } from '../hoster/credentials.mjs';

export const HOSTER_GET = { netangels: getNetangelsServer, hetzner: getHetznerServer, digitalocean: getDigitalOceanServer };
export const SERVER_GONE = 'server_gone';
const SERVER_DONE = new Set(['deleted', SERVER_GONE]);
const BUSY_INTENT = new Set(['awaiting_ssh', 'probing', 'applying', 'queued']);
const POOL_KINDS = ['servers', 'bots', 'models'];

// Наш сервер: ВМ на площадке пула или сервер из пула. Сервер клиента остаётся у него — архив разрешён с отметкой.
export function isOurServer(rec) {
  return rec.platform_account_id === POOL_PLATFORM_ACCOUNT || Boolean(rec.pool_server_id);
}

// Невыполненные предусловия архива. Каждый пункт: { code, detail }.
export async function archiveBlockers({ rec, pools = null, agentAuth = null, intents = null, serverWithClient = false }) {
  const out = [];
  const serverAlive = rec.provider_server_id && !SERVER_DONE.has(rec.status);
  if (serverAlive && !(serverWithClient && !isOurServer(rec))) {
    out.push({ code: isOurServer(rec) ? 'server_alive' : 'server_alive_client', detail: String(rec.provider_server_id) });
  }
  if (pools?.list) {
    for (const kind of POOL_KINDS) {
      let rows = [];
      try { rows = await pools.list(kind); } catch { rows = []; }
      const held = (rows || []).filter((row) => row.installation_id === rec.id && row.status !== 'free');
      if (held.length) out.push({ code: 'pool_held', detail: kind });
    }
  }
  if (agentAuth?.assignedTo) {
    let mine = [];
    try { mine = await agentAuth.assignedTo(rec.id); } catch { mine = []; }
    if (mine.length) out.push({ code: 'auth_assigned', detail: mine.map((row) => row.agent).join(', ') });
  }
  if (intents?.listByInstallation) {
    const busy = (await intents.listByInstallation(rec.id)).filter((row) => BUSY_INTENT.has(row.status));
    if (busy.length) out.push({ code: 'job_running', detail: busy[0].type || '' });
  }
  return out;
}

// Ручная проверка ВМ у хостера. 404 — ВМ нет: статус server_gone. Сбой сети — без изменений.
// Повторы и ожидания — по правилам callApi конкретного хостера (NetAngels: busy 10 с, сеть с backoff только для GET).
export async function checkHosterServer({ rec, account, clients, getters = HOSTER_GET, now = () => new Date().toISOString() }) {
  if (!rec?.provider_server_id) return { ok: false, error: 'no_server' };
  if (!account?.token) return { ok: false, error: 'no_platform_token' };
  const provider = account.provider || rec.provider;
  const get = getters[provider];
  if (!get) return { ok: false, error: 'unsupported_hoster' };
  const checkedAt = now();
  try {
    const vm = await get({ token: account.token, serverId: rec.provider_server_id });
    const state = String(vm?.status || '');
    await clients.updateInstallation(rec.id, { server_checked_at: checkedAt, server_state: state });
    return { ok: true, exists: true, state, checkedAt, status: rec.status || '' };
  } catch (err) {
    if (err?.status !== 404) return { ok: false, error: 'hoster_unreachable' };
    const patch = { server_checked_at: checkedAt, server_state: 'missing' };
    // Удалённую нами ВМ статус deleted не меняет. Иначе — «Сервера нет у хостера».
    if (rec.status !== 'deleted') Object.assign(patch, { status: SERVER_GONE, bot_installed: false });
    await clients.updateInstallation(rec.id, patch);
    return { ok: true, exists: false, state: 'missing', checkedAt, status: patch.status || rec.status };
  }
}
