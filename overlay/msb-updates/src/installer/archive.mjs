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

function safeToken(raw, fallback) {
  const value = String(raw || '').trim();
  return /^[a-zA-Z0-9_.@-]{1,80}$/.test(value) ? value : fallback;
}

function compactError(raw) {
  const lines = String(raw || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const picked = lines.find((line) => !line.startsWith('Warning: Permanently added')) || lines[0] || 'ssh_unreachable';
  return picked.slice(0, 240);
}

function buildSshProbeCommand({ seatUser, botUnit }) {
  const seat = safeToken(seatUser, 'client');
  const unit = safeToken(botUnit, 'msb-bot@default');
  return [
    'echo "MSB_SSH_OK=1"',
    'echo "MSB_USER=$(whoami 2>/dev/null || true)"',
    'echo "MSB_HOST=$(hostname -s 2>/dev/null || hostname 2>/dev/null || true)"',
    'if sudo -n true 2>/dev/null; then echo "MSB_SUDO=1"; else echo "MSB_SUDO=0"; fi',
    'HOME_DIR="/home/' + seat + '"',
    'if sudo -n test -d "$HOME_DIR/.msb" 2>/dev/null || test -d "$HOME_DIR/.msb" 2>/dev/null; then echo "MSB_INSTALLED=1"; else echo "MSB_INSTALLED=0"; fi',
    'STATE=$(systemctl is-active ' + unit + ' 2>/dev/null || echo "unknown")',
    'echo "MSB_BOT_STATE=$STATE"',
    'VER=$(sudo -n node -p "try{JSON.parse(require(\\"fs\\").readFileSync(process.argv[1],\\"utf8\\")).version||\\"\\"}catch{\\"\\"}" "$HOME_DIR/.msb/bot/package.json" 2>/dev/null || true)',
    'echo "MSB_BOT_VERSION=$VER"',
  ].join('; ');
}

function parseSshProbe(stdout, { user, botUnit }) {
  const map = {};
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const idx = line.indexOf('=');
    if (idx > 0 && line.startsWith('MSB_')) {
      map[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
  }
  const botState = map.MSB_BOT_STATE || 'unknown';
  return {
    reachable: map.MSB_SSH_OK === '1',
    user: map.MSB_USER || user || 'root',
    hostname: map.MSB_HOST || null,
    sudo: map.MSB_SUDO === '1',
    msbInstalled: map.MSB_INSTALLED === '1',
    botUnit: botUnit || 'msb-bot@default',
    botState,
    botActive: botState === 'active',
    botVersion: map.MSB_BOT_VERSION || null,
    error: null,
  };
}

// Ручная проверка сервера по SSH (для своего сервера без хостера или дополнительно к хостеру).
export async function checkSshServer({ rec, run, clients = null, now = () => new Date().toISOString(), persist = true }) {
  if (!rec?.host) return { ok: false, error: 'no_host' };
  if (typeof run !== 'function') return { ok: false, error: 'ssh_unavailable' };
  const checkedAt = now();
  const botUnit = safeToken(rec.bot_unit, 'msb-bot@default');
  const command = buildSshProbeCommand({ seatUser: rec.seat_user, botUnit });
  const primaryUser = rec.admin_key_installed === true ? (rec.admin_user || 'msb-admin') : (rec.ssh_user || 'root');
  let res = await run(rec.host, { port: rec.port || 22, user: primaryUser, command, timeoutMs: 20000 });
  let usedUser = primaryUser;
  if (!res?.ok && rec.admin_key_installed === true && rec.ssh_user && rec.ssh_user !== primaryUser) {
    const fallback = await run(rec.host, { port: rec.port || 22, user: rec.ssh_user, command, timeoutMs: 20000 });
    if (fallback?.ok) {
      res = fallback;
      usedUser = rec.ssh_user;
    }
  }
  if (!res?.ok || !String(res.stdout || '').includes('MSB_SSH_OK=1')) {
    const ssh = {
      reachable: false,
      user: usedUser,
      hostname: null,
      sudo: false,
      msbInstalled: false,
      botUnit,
      botState: 'unknown',
      botActive: false,
      botVersion: null,
      error: compactError(res?.stderr || res?.stdout || 'ssh_unreachable'),
    };
    if (persist && clients) {
      await clients.updateInstallation(rec.id, {
        server_checked_at: checkedAt,
        server_state: 'ssh_unreachable',
        server_check: ssh,
      });
    }
    return {
      ok: true,
      mode: 'ssh',
      exists: false,
      reachable: false,
      state: 'ssh_unreachable',
      checkedAt,
      status: rec.status || '',
      ssh,
    };
  }
  const ssh = parseSshProbe(res.stdout, { user: usedUser, botUnit });
  const state = ssh.botActive
    ? 'bot_active'
    : ssh.msbInstalled
      ? ('bot_' + (ssh.botState || 'inactive'))
      : 'ssh_ok';
  if (persist && clients) {
    const patch = {
      server_checked_at: checkedAt,
      server_state: state,
      server_check: ssh,
    };
    if (ssh.botActive && rec.bot_installed !== true) patch.bot_installed = true;
    await clients.updateInstallation(rec.id, patch);
  }
  return {
    ok: true,
    mode: 'ssh',
    exists: true,
    reachable: true,
    state,
    checkedAt,
    status: rec.status || '',
    ssh,
  };
}
