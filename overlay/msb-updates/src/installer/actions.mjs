// Действия карточки установщика. Тот же воркер, что у бота: намерение или прямой вызов.
// Вход: запись установки и действие сотрудника. Выход: состояние без токенов.
// Проверка: tests/installer-actions.test.mjs.

import { hubLogin } from '../ssh/admin-bootstrap.mjs';
import { channelsFor } from '../channels/policy.mjs';
import { backupRestoreRequest } from '../ssh/backup-restore.mjs';
import { isTelegramBotToken } from '../store/clients.mjs';
import { archiveBlockers, isOurServer } from './archive.mjs';
import { createNetangelsPower, manualPower } from '../jobs/expiry.mjs';
import { refReserveKey } from '../pools/ref.mjs';
import { AGENT_AUTH, agentOf } from '../pools/agent-auth.mjs';

const CONFIRM = new Set(['system_reinstall', 'bot_remove', 'server_delete', 'drop_admin_key', 'data_wipe', 'server_recreate', 'server_stop', 'server_start']);

function fail(code) {
  return Object.assign(new Error(code), { code });
}

const ACTIVE_INTENT = new Set(['queued', 'awaiting_ssh', 'probing', 'applying']);

function operationOf(intent) {
  const logs = Array.isArray(intent?.log) ? intent.log : [];
  const last = logs.length ? logs[logs.length - 1] : null;
  return {
    id: intent.id,
    type: intent.type || '',
    status: intent.status || '',
    active: ACTIVE_INTENT.has(intent.status),
    createdAt: intent.created_at || null,
    updatedAt: intent.updated_at || null,
    error: intent.error || null,
    lastLog: last?.line ? String(last.line) : null,
    lastLogAt: last?.at || null,
    log: logs.slice(-8).map((entry) => ({ at: entry?.at || null, line: String(entry?.line || '') })),
  };
}

function authViewOf(slot) {
  return {
    id: slot.id,
    agent: slot.agent,
    label: slot.label || null,
    status: slot.status,
    assignedAt: slot.assigned_at || null,
    deliveredAt: slot.delivered_at || null,
    error: slot.error || null,
  };
}

function cardOf(rec, ops = null, auths = null, latestCore = null) {
  return {
    id: rec.id,
    host: rec.host || null,
    port: rec.port || 22,
    sshUser: rec.ssh_user || 'root',
    status: rec.status || '',
    error: rec.error || null,
    provider: rec.provider || null,
    providerServerId: rec.provider_server_id || null,
    hasHoster: Boolean(rec.provider_server_id),
    adminTgUserId: rec.admin_tg_user_id || null,
    adminKeyInstalled: rec.admin_key_installed === true,
    botInstalled: rec.bot_installed === true,
    botUnit: rec.bot_unit || null,
    warnings: Array.isArray(rec.warnings) ? rec.warnings.map(String) : [],
    seatUser: rec.seat_user || null,
    origin: rec.origin || '',
    channels: channelsFor('client'),
    poolServerId: rec.pool_server_id || null,
    poolBotId: rec.pool_bot_id || null,
    poolModelId: rec.pool_model_id || null,
    ourServer: isOurServer(rec),
    serverCheckedAt: rec.server_checked_at || null,
    serverState: rec.server_state || null,
    serverCheck: rec.server_check || null,
    activeOperation: ops ? (ops.active || null) : null,
    recentOperations: ops ? (ops.recent || []) : [],
    agentAuths: Array.isArray(auths) ? auths.map(authViewOf) : [],
    coreVersion: rec.core_version || null,
    corePresent: typeof rec.core_present === 'boolean' ? rec.core_present : null,
    coreCheckedAt: rec.core_checked_at || null,
    latestCoreVersion: latestCore || null,
    updateAvailable: Boolean(latestCore && rec.core_version && rec.core_version !== latestCore),
    archivedAt: rec.archived_at || null,
    archivedBy: rec.archived_by || null,
    archiveReason: rec.archive_reason || '',
  };
}

function sshUser(raw) {
  const text = String(raw || '').trim();
  const lowered = text.toLowerCase();
  const username = text === '' || text === '-' || lowered === 'root' || lowered === 'по умолчанию' ? 'root' : text;
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(username)) return null;
  return username;
}

function hostOf(raw) {
  let host = String(raw || '').trim();
  let port = 22;
  if (host.includes(':') && !host.includes('://')) {
    const [name, extra] = host.split(':');
    host = name;
    port = Number(extra) || 22;
  }
  if (!host || /\s/.test(host)) return null;
  return { host, port };
}

function adminId(raw) {
  const owner = Number(String(raw || '').trim());
  return Number.isSafeInteger(owner) && owner > 0 ? owner : 0;
}

export function createInstallerActions({ clients, intents, worker, secretBox, config, pools = null, agentAuth = null, jobs = null, power = null, releases = null }) {
  function actorId() {
    const id = Number(config.adminIds?.[0]);
    if (!Number.isSafeInteger(id) || id <= 0) throw fail('no_admin');
    return id;
  }

  async function need(installationId) {
    const rec = await clients.getInstallation(String(installationId || ''));
    if (!rec) throw fail('not_found');
    return rec;
  }

  function needHost(rec) {
    if (!rec.host) throw fail('no_host');
  }

  function needConfirm(action, input) {
    const wipe = action === 'bot_reinstall' && input.reinstall === 'wipe';
    if ((CONFIRM.has(action) || wipe) && input.confirm !== true) throw fail('confirm_required');
  }

  async function opsOf(installationId) {
    if (!intents?.listByInstallation) return { active: null, recent: [] };
    let rows = [];
    try { rows = await intents.listByInstallation(installationId); } catch { rows = []; }
    const sorted = (rows || []).slice().sort((a, b) =>
      String(b.updated_at || b.created_at || '').localeCompare(String(a.updated_at || a.created_at || ''))
    );
    const mapped = sorted.slice(0, 6).map(operationOf);
    const active = mapped.find((op) => op.active) || null;
    return { active, recent: mapped };
  }

  async function authsOf(installationId) {
    if (!agentAuth?.assignedTo) return [];
    try { return await agentAuth.assignedTo(installationId); } catch { return []; }
  }

  async function latestCore() {
    try { return (await releases?.getIndex?.('core'))?.latest || null; } catch { return null; }
  }

  async function cardWithOps(rec) {
    const [ops, auths, latest] = await Promise.all([opsOf(rec.id), authsOf(rec.id), latestCore()]);
    return cardOf(rec, ops, auths, latest);
  }

  // Версия core читается с сервера по SSH; список не ждёт SSH дольше общего предела.
  async function refreshCore(rec) {
    if (!rec?.host || rec.archived_at || !worker?.readCoreVersion) return rec;
    try { await worker.readCoreVersion(rec); } catch { /* версия остаётся прежней */ }
    return (await clients.getInstallation(rec.id)) || rec;
  }

  const refreshing = new Set();
  function refreshCoreInBackground(rows) {
    if (!worker?.readCoreVersion) return;
    const stale = Date.now() - 10 * 60 * 1000;
    for (const rec of rows) {
      if (!rec.host || rec.archived_at || refreshing.has(rec.id)) continue;
      const at = Date.parse(rec.core_checked_at || '') || 0;
      if (at > stale) continue;
      refreshing.add(rec.id);
      Promise.resolve(worker.readCoreVersion(rec)).catch(() => {}).finally(() => refreshing.delete(rec.id));
    }
  }

  async function hasOpenOperation(installationId) {
    const ops = await opsOf(installationId);
    return Boolean(ops.active);
  }

  async function queue(rec, type, extra = {}) {
    const intent = await intents.create({
      type,
      tg_user_id: actorId(),
      host: rec.host || null,
      port: rec.port || 22,
      ssh_user: hubLogin(rec),
      installation_id: rec.id,
      ...extra,
    });
    if (worker?.enqueue) await worker.enqueue(intent.id);
    return { intentId: intent.id, installation: await cardWithOps(rec) };
  }

  return {
    async list() {
      const rows = await clients.listInstallations();
      refreshCoreInBackground(rows);
      return Promise.all(rows.map((rec) => cardWithOps(rec)));
    },

    async run(input) {
      const action = String(input?.action || '');
      needConfirm(action, input || {});
      if (action === 'status') {
        const rec = await need(input.installationId);
        return { installation: await cardWithOps(await refreshCore(rec)) };
      }
      if (action === 'bot_update') {
        const rec = await need(input.installationId);
        if (rec.archived_at) throw fail('archived_readonly');
        needHost(rec);
        if (await hasOpenOperation(rec.id)) throw fail('operation_running');
        if (!(await latestCore())) throw fail('no_release');
        return queue(rec, 'bot_update');
      }
      if (action === 'bot_update_all') {
        const latest = await latestCore();
        if (!latest) throw fail('no_release');
        const rows = await clients.listInstallations();
        const queued = [];
        const upToDate = [];
        const skipped = [];
        for (const rec of rows) {
          if (rec.archived_at) { skipped.push({ id: rec.id, reason: 'archived' }); continue; }
          if (!rec.host) { skipped.push({ id: rec.id, reason: 'no_host' }); continue; }
          if (['deleted', 'server_gone'].includes(rec.status)) { skipped.push({ id: rec.id, reason: 'no_server' }); continue; }
          const fresh = await refreshCore(rec);
          const present = fresh.bot_installed === true || fresh.core_present === true;
          if (!present) { skipped.push({ id: rec.id, reason: 'bot_not_installed' }); continue; }
          if (fresh.core_version && fresh.core_version === latest) { upToDate.push(rec.id); continue; }
          if (await hasOpenOperation(rec.id)) { skipped.push({ id: rec.id, reason: 'operation_running' }); continue; }
          const q = await queue(rec, 'bot_update');
          queued.push({ id: rec.id, intentId: q.intentId, from: fresh.core_version || null });
        }
        return {
          latestCoreVersion: latest,
          queued,
          upToDate,
          skipped,
          counts: { queued: queued.length, upToDate: upToDate.length, skipped: skipped.length },
        };
      }
      if (action === 'system_reinstall') {
        const rec = await need(input.installationId);
        needHost(rec);
        return queue(rec, 'system_setup');
      }
      if (action === 'bot_install' || (action === 'bot_reinstall' && input.reinstall === 'wipe')) {
        const rec = await need(input.installationId);
        needHost(rec);
        if (!isTelegramBotToken(input.botToken)) throw fail('bad_token');
        const owner = adminId(input.adminId);
        if (!owner) throw fail('bad_admin');
        secretBox.put(rec.id, String(input.botToken).trim());
        return queue(rec, 'bot_install', {
          admin_tg_user_id: owner,
          reinstall: input.reinstall === 'wipe' ? 'wipe' : null,
        });
      }
      if (action === 'bot_reinstall') {
        const rec = await need(input.installationId);
        needHost(rec);
        if (input.reinstall !== 'keep') throw fail('bad_reinstall');
        return queue(rec, 'bot_install', { reinstall: 'keep' });
      }
      if (action === 'change_token') {
        const rec = await need(input.installationId);
        if (!isTelegramBotToken(input.botToken)) throw fail('bad_token');
        const result = await worker.setBotToken(rec.id, String(input.botToken).trim());
        if (!result?.ok) throw fail(result?.error || 'bot_token_failed');
        return { installation: cardOf(rec) };
      }
      if (action === 'change_admin') {
        const rec = await need(input.installationId);
        const owner = adminId(input.adminId);
        if (!owner) throw fail('bad_admin');
        const result = await worker.setAdminId(rec.id, owner);
        if (!result?.ok) throw fail(result?.error || 'admin_failed');
        const fresh = await clients.getInstallation(rec.id);
        return { installation: cardOf(fresh || rec) };
      }
      if (action === 'bot_remove') {
        const rec = await need(input.installationId);
        needHost(rec);
        return queue(rec, 'bot_remove');
      }
      if (action === 'server_delete') {
        const rec = await need(input.installationId);
        if (!rec.provider_server_id) throw fail('no_server');
        return queue(rec, 'server_delete', { provider_server_id: rec.provider_server_id, ssh_user: rec.ssh_user || 'root' });
      }
      if (action === 'data_wipe') {
        const rec = await need(input.installationId);
        needHost(rec);
        return queue(rec, 'data_wipe');
      }
      if (action === 'server_recreate') {
        const rec = await need(input.installationId);
        if (!rec.provider_server_id) throw fail('no_server');
        return queue(rec, 'server_recreate', {
          provider_server_id: rec.provider_server_id,
          platform_account_id: rec.platform_account_id,
        });
      }
      if (action === 'backup_restore') {
        const spec = backupRestoreRequest(input);
        if (!spec) throw fail('bad_restore');
        const rec = await need(input.installationId);
        needHost(rec);
        return queue(rec, 'backup_restore', {
          backup_kind: spec.kind,
          backup_storage: spec.storage,
          backup_stamp: spec.stamp,
        });
      }
      if (action === 'drop_admin_key') {
        const rec = await need(input.installationId);
        const result = await worker.dropAdminKey(rec.id);
        if (!result?.ok) throw fail(result?.error || 'drop_failed');
        return { installation: cardOf(rec) };
      }
      if (action === 'server_check') {
        const rec = await need(input.installationId);
        if (!rec.provider_server_id && !rec.host) throw fail('no_server');
        if (!worker?.checkServer) throw fail('check_unavailable');
        const result = await worker.checkServer(rec.id);
        if (result?.ok && (result.reachable === true || result.ssh?.reachable === true || result.exists === true)) {
          await refreshCore(await need(rec.id));
        }
        if (!result?.ok) {
          const passthrough = new Set(['no_server', 'no_host', 'ssh_unavailable', 'no_platform_token', 'unsupported_hoster']);
          throw fail(passthrough.has(result?.error) ? result.error : 'hoster_unreachable');
        }
        return {
          installation: await cardWithOps(await need(rec.id)),
          check: {
            mode: result.mode || (rec.provider_server_id ? 'hoster' : 'ssh'),
            exists: result.exists === true,
            reachable: result.reachable === true || (result.mode !== 'ssh' && result.exists === true),
            state: result.state || '',
            checkedAt: result.checkedAt,
            status: result.status || '',
            ssh: result.ssh || null,
          },
        };
      }
      if (action === 'agent_auth_apply') {
        const rec = await need(input.installationId);
        if (rec.archived_at) throw fail('archived_readonly');
        needHost(rec);
        if (!agentAuth) throw fail('agent_auth_unavailable');
        if (!worker?.deliverAgentAuth) throw fail('ssh_unavailable');
        const requestedSlotId = String(input.slotId || '').trim();
        let requestedAgent = '';
        if (input.agent !== undefined && input.agent !== null && String(input.agent).trim() !== '') {
          try { requestedAgent = agentOf(input.agent); } catch { throw fail('bad_agent'); }
        }
        if (!requestedSlotId && !requestedAgent) throw fail('bad_agent');
        let slot = null;
        let reused = false;
        const info = { host: rec.host, provider_server_id: rec.provider_server_id || null };
        if (requestedSlotId) {
          const claimed = await agentAuth.claimSlot(requestedSlotId, rec.id, info);
          slot = claimed.slot;
          reused = claimed.reused === true;
          if (requestedAgent && slot.agent !== requestedAgent) {
            if (!reused) await agentAuth.giveBack(slot.id, null).catch(() => {});
            throw fail('bad_agent');
          }
        } else {
          const existing = (await agentAuth.assignedTo(rec.id)).find((row) => row.agent === requestedAgent) || null;
          slot = await agentAuth.claim(requestedAgent, rec.id, info);
          if (!slot) throw fail('no_auth_slot');
          reused = Boolean(existing && existing.id === slot.id);
        }
        const stamp = () => new Date().toISOString();
        const log = [
          { at: stamp(), line: (reused ? 'Повторная доставка слота ' : 'Выделен слот пула ') + slot.id + ' (' + slot.agent + (slot.label ? ' · ' + slot.label : '') + ')' },
          { at: stamp(), line: 'Доставка файлов авторизации на ' + rec.host + ' (пользователь ' + (rec.seat_user || 'client') + ')' },
        ];
        const delivered = await worker.deliverAgentAuth(rec.id, [slot]);
        if (!delivered?.ok) {
          const errCode = delivered?.error || 'agent_auth_delivery_failed';
          if (!reused) {
            await agentAuth.giveBack(slot.id, null).catch(() => {});
            log.push({ at: stamp(), line: 'Доставка не удалась (' + errCode + '), слот ' + slot.id + ' возвращён в пул' });
          } else {
            log.push({ at: stamp(), line: 'Повторная доставка не удалась (' + errCode + ')' });
          }
          await intents.create({
            type: 'agent_auth_apply',
            tg_user_id: actorId(),
            host: rec.host,
            port: rec.port || 22,
            ssh_user: hubLogin(rec),
            installation_id: rec.id,
            status: 'failed',
            error: errCode,
            log,
          }).catch(() => {});
          throw fail(errCode);
        }
        log.push({ at: stamp(), line: 'Авторизация ' + slot.agent + ' доставлена на сервер' });
        const intent = await intents.create({
          type: 'agent_auth_apply',
          tg_user_id: actorId(),
          host: rec.host,
          port: rec.port || 22,
          ssh_user: hubLogin(rec),
          installation_id: rec.id,
          status: 'done',
          log,
        }).catch(() => null);
        const freshSlot = agentAuth.get ? await agentAuth.get(slot.id).catch(() => slot) : slot;
        return {
          intentId: intent?.id || '',
          installation: await cardWithOps(await need(rec.id)),
          slot: freshSlot,
          reused,
          delivered: delivered.delivered || [slot.id],
          agents: Object.keys(AGENT_AUTH),
        };
      }
      if (action === 'server_stop' || action === 'server_start') {
        // Только админ: право проверяет CRM (ADMIN_ACTIONS), как для server_delete.
        const ctl = power || createNetangelsPower({ poolPlatform: pools?.platformSecret ? () => pools.platformSecret() : null });
        const result = await manualPower({ action, installationId: input.installationId, clients, jobs, power: ctl });
        return { installation: cardOf(result.installation), power: result.power };
      }
      if (action === 'archive_check') {
        const rec = await need(input.installationId);
        const blockers = await archiveBlockers({ rec, pools, agentAuth, intents, serverWithClient: input.serverWithClient === true });
        return { installation: cardOf(rec), blockers };
      }
      if (action === 'archive') {
        const rec = await need(input.installationId);
        const reason = String(input.reason || '').trim().slice(0, 300);
        if (!reason) throw fail('bad_reason');
        if (rec.archived_at) return { installation: cardOf(rec), archived: true };
        const blockers = await archiveBlockers({ rec, pools, agentAuth, intents, serverWithClient: input.serverWithClient === true });
        if (blockers.length) throw Object.assign(fail('archive_blocked'), { blockers });
        const saved = await clients.updateInstallation(rec.id, {
          archived_at: new Date().toISOString(),
          archived_by: String(input.actor || 'crm').slice(0, 120),
          archive_reason: reason,
          server_with_client: input.serverWithClient === true && Boolean(rec.provider_server_id),
        });
        // Бронь сервера пула (код r-… ссылки или бронь под установку) снимается: архивной установке сервер не нужен.
        let releasedRefs = 0;
        if (pools?.list && pools?.reserveServer) {
          const keys = new Set(['installation:' + rec.id]);
          const refKey = refReserveKey(saved.reserve_ref);
          if (refKey) keys.add(refKey);
          if (saved.reserve_tag) keys.add('tag:' + String(saved.reserve_tag).trim().toLowerCase());
          try {
            for (const row of (await pools.list('servers')) || []) {
              if (row.status === 'free' && row.reserved_for && keys.has(row.reserved_for)) {
                await pools.reserveServer(row.id, null);
                releasedRefs += 1;
              }
            }
          } catch { /* бронь снимут вручную во вкладке «Брони» */ }
        }
        return { installation: cardOf(saved), archived: true, releasedRefs };
      }
      if (action === 'unarchive') {
        const rec = await need(input.installationId);
        const saved = rec.archived_at
          ? await clients.updateInstallation(rec.id, { archived_at: null, archived_by: null, archive_reason: '' })
          : rec;
        return { installation: cardOf(saved), archived: false };
      }
      if (action === 'hoster') return openHoster(input);
      if (action === 'setup') return openSetup(input);
      if (action === 'migrate') return openMigrate(input);
      throw fail('bad_action');
    },
  };

  async function openHoster(input) {
    const provider = input.provider === 'netangels' || input.provider === 'hetzner' || input.provider === 'digitalocean'
      ? input.provider
      : '';
    if (!provider) throw fail('bad_provider');
    const botToken = String(input.botToken || '').trim();
    if (botToken && !isTelegramBotToken(botToken)) throw fail('bad_token');
    const actor = actorId();
    await clients.upsertFromTelegram({ id: actor });
    let account;
    try {
      account = await clients.savePlatformToken(actor, { provider, token: input.platformToken });
    } catch (err) {
      throw fail(err.code || 'bad_platform_token');
    }
    const installation = await clients.createInstallation({
      owner_tg_user_id: actor,
      origin: 'hoster',
      provider,
      platform_account_id: account.id,
      ssh_user: 'root',
      status: 'creating',
      name: String(input.name || '').trim().slice(0, 120) || null,
    });
    if (botToken) secretBox.put(installation.id, botToken);
    const queued = await queue(installation, 'system_setup', {
      ssh_user: 'root',
      platform_account_id: account.id,
      host: null,
    });
    return queued;
  }

  async function openSetup(input) {
    const where = hostOf(input.host);
    if (!where) throw fail('bad_host');
    const username = sshUser(input.sshUser);
    if (!username) throw fail('bad_user');
    const owner = adminId(input.ownerId) || actorId();
    const botToken = String(input.botToken || '').trim();
    if (botToken && !isTelegramBotToken(botToken)) throw fail('bad_token');
    const installation = await clients.createInstallation({
      owner_tg_user_id: owner,
      origin: 'setup',
      host: where.host,
      port: Number(input.port) || where.port,
      ssh_user: username,
      status: 'creating',
      shared: input.shared === true,
      name: String(input.name || '').trim().slice(0, 120) || null,
    });
    if (botToken) secretBox.put(installation.id, botToken);
    return queue(installation, 'system_setup', { ssh_user: username, host: where.host, port: installation.port });
  }

  async function openMigrate(input) {
    const where = hostOf(input.host);
    if (!where) throw fail('bad_host');
    const username = sshUser(input.sshUser);
    if (!username) throw fail('bad_user');
    const actor = actorId();
    await clients.upsertFromTelegram({ id: actor });
    const installation = await clients.createInstallation({
      owner_tg_user_id: actor,
      origin: 'iia_migration',
      host: where.host,
      port: Number(input.port) || where.port,
      ssh_user: username,
      status: 'creating',
    });
    return queue(installation, 'system_setup', {
      ssh_user: username,
      host: where.host,
      port: installation.port,
      migrate_from: 'iia',
    });
  }
}
