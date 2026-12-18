// Очередь заданий ставит то же SSH-намерение, которое уже выполняет воркер.
// Второе не создаётся, если по этой установке и этому типу намерение уже идёт
// или закончилось после самого задания. Банк и SSH сюда не входят.
// Проверка: tests/drive.test.mjs.

import { hubLogin } from '../ssh/admin-bootstrap.mjs';
import { backupRestoreRequest } from '../ssh/backup-restore.mjs';

export const SSH_JOBS = Object.freeze({
  system_setup: 'system_setup',
  system_reinstall: 'system_setup',
  bot_install: 'bot_install',
  bot_reinstall: 'bot_install',
  bot_update: 'bot_update',
  bot_remove: 'bot_remove',
  data_wipe: 'data_wipe',
  server_recreate: 'server_recreate',
  server_delete: 'server_delete',
  backup_restore: 'backup_restore',
});

const OPEN = new Set(['queued', 'awaiting_ssh', 'probing', 'applying']);

export async function driveJobs({ jobs, intents, clients, actorId, now = new Date(), graceMs = 5000 }) {
  const pending = await jobs.listPending();
  for (const job of pending) {
    const intentType = SSH_JOBS[job.type];
    if (!intentType) continue;
    const related = (await intents.listByInstallation(job.installation_id))
      .filter((item) => item.type === intentType);
    const open = related.find((item) => OPEN.has(item.status));
    if (open) {
      await jobs.claim(job.id, { intent_id: open.id });
      continue;
    }
    const finished = related.find((item) => item.status === 'done' && item.created_at >= job.created_at);
    if (finished) {
      await jobs.complete(job.id, { intent_id: finished.id });
      continue;
    }
    if (now.getTime() - Date.parse(job.created_at) < graceMs) continue;
    const rec = clients ? await clients.getInstallation(job.installation_id) : null;
    if (!rec) {
      await jobs.fail(job.id, 'not_found');
      continue;
    }
    if (!rec.host && intentType !== 'system_setup' && intentType !== 'server_delete') {
      await jobs.fail(job.id, 'no_host');
      continue;
    }
    const spec = job.type === 'backup_restore' ? backupRestoreRequest(job.payload) : null;
    if (job.type === 'backup_restore' && !spec) {
      await jobs.fail(job.id, 'bad_restore');
      continue;
    }
    const reinstall = job.payload?.reinstall === 'keep' || job.payload?.reinstall === 'wipe'
      ? job.payload.reinstall
      : null;
    const intent = await intents.create({
      type: intentType,
      tg_user_id: actorId,
      host: rec.host || null,
      port: rec.port || 22,
      ssh_user: hubLogin(rec),
      installation_id: rec.id,
      provider_server_id: rec.provider_server_id || null,
      platform_account_id: rec.platform_account_id || null,
      reinstall,
      admin_tg_user_id: job.payload?.admin_tg_user_id || null,
      backup_kind: spec?.kind || null,
      backup_storage: spec?.storage || null,
      backup_stamp: spec?.stamp || null,
    });
    await jobs.claim(job.id, { intent_id: intent.id });
  }
}
