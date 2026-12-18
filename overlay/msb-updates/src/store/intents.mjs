import path from 'node:path';
import { storePaths } from './paths.mjs';
import { ensureDir, id, nowIso, readJson, writeJsonAtomic } from '../util.mjs';

function positiveId(value) {
  const owner = Number(value);
  return Number.isSafeInteger(owner) && owner > 0 ? owner : null;
}

export function createIntentStore(dataDir) {
  const p = storePaths(dataDir);

  async function init() {
    await ensureDir(p.intents);
  }

  async function create(input) {
    await init();
    const intentId = id('intent');
    const rec = {
      id: intentId,
      type: input.type,
      tg_user_id: Number(input.tg_user_id),
      host: input.host || null,
      port: input.port || 22,
      ssh_user: input.ssh_user || 'client',
      installation_id: input.installation_id || null,
      platform_account_id: input.platform_account_id || null,
      provider_server_id: input.provider_server_id || null,
      migrate_from: input.migrate_from === 'iia' ? 'iia' : null,
      admin_tg_user_id: positiveId(input.admin_tg_user_id),
      reinstall: input.reinstall === 'keep' || input.reinstall === 'wipe' ? input.reinstall : null,
      backup_kind: ['projects', 'workspace', 'bot'].includes(input.backup_kind) ? input.backup_kind : null,
      backup_storage: ['local', 'yandex', 'gdrive'].includes(input.backup_storage) ? input.backup_storage : null,
      backup_stamp: /^\d{4}-\d{2}-\d{2}T\d{6}Z$/.test(String(input.backup_stamp || '')) ? input.backup_stamp : null,
      skip_iia_backup: input.skip_iia_backup === true,
      status: input.status || 'awaiting_ssh',
      attempts: 0,
      next_attempt_at: null,
      created_at: nowIso(),
      updated_at: nowIso(),
      log: Array.isArray(input.log) ? input.log : [],
      result: input.result ?? null,
      error: input.error || null,
      box_id: null,
      core_version: null,
      ext_version: null,
    };
    await save(rec);
    return rec;
  }

  async function get(intentId) {
    return readJson(path.join(p.intents, `${intentId}.json`), null);
  }

  async function save(rec) {
    rec.updated_at = nowIso();
    await writeJsonAtomic(path.join(p.intents, `${rec.id}.json`), rec);
    return rec;
  }

  async function appendLog(intentId, line) {
    const rec = await get(intentId);
    if (!rec) return null;
    rec.log.push({ at: nowIso(), line: String(line).slice(0, 2000) });
    if (rec.log.length > 200) rec.log = rec.log.slice(-200);
    return save(rec);
  }

  async function setStatus(intentId, status, patch = {}) {
    const rec = await get(intentId);
    if (!rec) return null;
    Object.assign(rec, patch, { status });
    return save(rec);
  }

  async function listByUser(tgUserId, limit = 20) {
    await init();
    const { readdir } = await import('node:fs/promises');
    const names = await readdir(p.intents);
    const all = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const rec = await readJson(path.join(p.intents, name), null);
      if (rec && rec.tg_user_id === Number(tgUserId)) all.push(rec);
    }
    all.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    return all.slice(0, limit);
  }

  async function listByInstallation(installationId) {
    await init();
    const { readdir } = await import('node:fs/promises');
    const names = await readdir(p.intents);
    const all = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const rec = await readJson(path.join(p.intents, name), null);
      if (rec && rec.installation_id === installationId) all.push(rec);
    }
    return all;
  }

  async function listPending(limit = 50) {
    await init();
    const { readdir } = await import('node:fs/promises');
    const names = await readdir(p.intents);
    const all = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const rec = await readJson(path.join(p.intents, name), null);
      if (rec && ['awaiting_ssh', 'probing', 'applying', 'queued'].includes(rec.status)) {
        if (!rec.host && rec.type !== 'system_setup' && rec.type !== 'server_delete') continue;
        all.push(rec);
      }
    }
    all.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    return all.slice(0, limit);
  }

  // Готовые к попытке намерения: queued или awaiting_ssh, срок next_attempt_at наступил.
  // Отложенные (backoff) не занимают места в выборке, поэтому не блокируют очередь.
  async function listRunnable(now = new Date(), limit = 5) {
    const at = now instanceof Date ? now.getTime() : Number(now);
    const all = await listPending(Number.MAX_SAFE_INTEGER);
    return all.filter((rec) => (rec.status === 'queued' || rec.status === 'awaiting_ssh')
      && (!rec.next_attempt_at || Date.parse(rec.next_attempt_at) <= at)).slice(0, limit);
  }

  return { init, create, get, save, appendLog, setStatus, listByUser, listByInstallation, listPending, listRunnable };
}
