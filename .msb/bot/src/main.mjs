/**
 * Владельцем процесса является main(): config → Telegram polling + schedulers;
 * shutdown прекращает приём, дожидается ходов и останавливает heartbeat.
 * Вход: [index.js](../index.js). Провайдеры подключает [createBot](./telegram/bot.mjs).
 * По задаче: сообщения/команды/кнопки → [createBot](./telegram/bot.mjs);
 * выполнение модели/сессия → [runAgentTurn](./agent/turn.mjs);
 * интервальные задачи и сохранённые таймеры → [autonomy scheduler](./autonomy/scheduler.mjs);
 * источники/дайджест → [monitor scheduler](./monitor/scheduler.mjs);
 * напоминания и идеи по беседам → [digest scheduler](./digest/scheduler.mjs);
 * профиль/папки → [paths](./paths.mjs), состояние → [state](./state.mjs);
 * восстановление выбранного проекта перед polling → [projects](./projects/restore.mjs).
 * Проверка exported runtime/shutdown: [profile smoke](../../../tools/release/profile-smoke.mjs),
 * [polling lifecycle](../tests/turn-lifecycle.test.mjs). Контракты — у модулей.
 */
import { assertRuntimeConfig, readConfig } from './config.mjs';
import { startHeartbeat } from './heartbeat.mjs';
import { startScheduler } from './autonomy/scheduler.mjs';
import { startMonitorScheduler } from './monitor/scheduler.mjs';
import { startBackupScheduler } from './backup/schedule.mjs';
import { startDigestScheduler } from './digest/scheduler.mjs';
import { runBackup } from './backup/run.mjs';
import { createBot, runPolling } from './telegram/bot.mjs';
import { ensureRoleFile } from './bots/team.mjs';
import { runMigrations } from './migrations/runner.mjs';
import { MIGRATIONS } from './migrations/list.mjs';
import { startDelegationPoller } from './bots/delegation-poller.mjs';
import { ensureDir, botRoot, sessionDir, autonomyDir } from './paths.mjs';
import { restoreProjectState } from './projects/restore.mjs';
import { monitorDir } from './monitor/config.mjs';

export async function main() {
  const cfg = readConfig();
  console.error(`[msb/open] boot version=${cfg.version} botId=${cfg.botId}`);
  assertRuntimeConfig(cfg);

  ensureDir(botRoot());
  ensureDir(sessionDir());
  ensureDir(autonomyDir());
  ensureDir(monitorDir());
  await restoreProjectState();

  const heartbeat = startHeartbeat();
  const bot = createBot(cfg);
  // Versioned data migrations after any code update ([runner](./migrations/runner.mjs)); never blocks the start.
  try {
    const migrated = await runMigrations({ migrations: MIGRATIONS, dryRun: process.env.MSB_MIGRATIONS_DRY_RUN === '1' });
    if (migrated.applied.length || migrated.failed.length || migrated.locked) {
      console.error('[msb/migrations] applied=' + migrated.applied.join(',') + ' failed=' + migrated.failed.map(f => f.id).join(',') +
        (migrated.locked ? ' (locked)' : ''));
    }
    if (cfg.adminId && migrated.notices.length && process.env.MSB_MIGRATIONS_DRY_RUN !== '1') {
      await bot.api.sendMessage(cfg.adminId, ['<b>Обновление бота</b>', ...migrated.notices].join('\n\n'), { parse_mode: 'HTML' })
        .catch(error => console.error('[msb/migrations] notice:', error?.message || error));
    }
  } catch (error) {
    console.error('[msb/migrations] runner:', error?.message || error);
  }
  await ensureRoleFile().catch(() => {});
  const delegations = startDelegationPoller({ api: bot.api, adminId: cfg.adminId });
  const scheduler = startScheduler({
    api: bot.api,
    adminId: cfg.adminId,
    timezone: cfg.timezone,
    scheduledTurns: bot[Symbol.for('msb.scheduledTurns')],
    runCodexPrompt: bot[Symbol.for('msb.savedCodexPrompt')],
    runCursorPrompt: bot[Symbol.for('msb.savedCursorPrompt')],
    readCodexQuota: bot[Symbol.for('msb.createSavedCodexQuotaReader')]?.(),
  });
  const monitor = startMonitorScheduler({
    api: bot.api,
    adminId: cfg.adminId,
  });
  const backups = startBackupScheduler({ run: runBackup });
  const digests = startDigestScheduler({
    api: bot.api,
    adminId: cfg.adminId,
    runCodex: bot[Symbol.for('msb.savedCodexPrompt')],
  });

  let shuttingDown = false;
  const shutdown = async (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    const savedDispatch = scheduler.stop();
    monitor.stop();
    backups.stop();
    digests.stop();
    delegations.stop();
    console.error(`[msb/open] ${sig} — shutting down`);
    try {
      await bot.stop();
    } catch {
      /* ignore */
    }
    await savedDispatch;
    heartbeat.stop();
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  await runPolling(bot);
}
