import path from 'node:path';
import os from 'node:os';
import fsp from 'node:fs/promises';
import { createHetznerServer, deleteHetznerServer, getHetznerServer } from '../hoster/hetzner.mjs';
import { createDigitalOceanServer, deleteDigitalOceanServer, getDigitalOceanServer } from '../hoster/digitalocean.mjs';
import { POOL_PLATFORM_ACCOUNT, resolveHoster } from '../hoster/credentials.mjs';
import {
  createNetangelsServer,
  deleteNetangelsServer,
  fitNetangelsMemory,
  getNetangelsServer,
  readRemoteMemoryMb,
  memoryFloorMb,
} from '../hoster/netangels.mjs';
import { readInstallSecret } from '../store/install-secrets.mjs';
import { redact } from '../util.mjs';
import { checkHosterServer, checkSshServer } from '../installer/archive.mjs';
import { buildAdminBootstrapScript, buildDropAdminKeyScript, hubLogin, nextSetupAction } from './admin-bootstrap.mjs';
import { buildTelegramEgressScript } from './telegram-egress.mjs';
import { allowTelegramForward, parseForward, revokeTelegramForward } from './telegram-forward.mjs';
import { buildIiaMigrationScript, parseBackupPath, parseBackupSpace } from './iia-migrate.mjs';
import { buildUpdatesUrlScript } from './updates-url.mjs';
import { buildSeatScript } from './seat.mjs';
import { buildBackupRestoreScript } from './backup-restore.mjs';
import { buildApplyBotTokenScript, buildBotInstallScript, buildBotRemoveScript, buildDataWipeScript, buildModelEnvScript, buildSetAdminScript, modelEnvKey } from './bot-install.mjs';
import { ensureHubKey } from './keys.mjs';
import { createSshRunner } from './remote.mjs';
import { deliverAuthSlots, pullAuthSlots } from './agent-auth-remote.mjs';
import { vmSize } from '../jobs/limits.mjs';
import { driveJobs } from '../jobs/drive.mjs';
import { telegramUnreachableIsWarning } from './telegram-gate.mjs';
import { buildBotUpdateScript, buildCoreBundle, buildCoreVersionProbe, parseCoreVersionProbe } from './bot-update.mjs';

export function createSshWorker({
  config, intents, clients = null, secretBox = null, jobs = null, onBotReady = null, onSystemReady = null,
  poolPlatform = null, agentAuth = null, now = () => Date.now(), installPollMs = 15000, releases = null,
  isTestInstallation = null, tokenRetryMs = 10000,
}) {
  let runner = null;
  let busy = false;
  let pubKey = '';

  async function start() {
    const key = await ensureHubKey(config.dataDir);
    pubKey = key.publicKey;
    runner = createSshRunner({
      privateKeyPath: key.privateKeyPath,
      strictHostKey: config.sshStrictHostKey,
    });
    setInterval(() => { tick().catch(() => {}); }, 5000);
  }

  function getPublicKey() {
    return pubKey;
  }

  async function runDetachedInstall(intent, user, script, timeoutMs) {
    const local = path.join(os.tmpdir(), `msb-bot-install-${String(intent.id).replace(/[^A-Za-z0-9_-]/g, '')}.sh`);
    await fsp.writeFile(local, script, { mode: 0o600 });
    let up;
    try {
      up = await runner.uploadFile(intent.host, { port: intent.port, user }, local, '/tmp/msb-bot-install.sh');
    } finally {
      await fsp.rm(local, { force: true });
    }
    if (!up?.ok) return { ok: false, stdout: '', stderr: String(up?.stderr || 'script upload failed') };
    const start = await runner.run(intent.host, {
      port: intent.port,
      user,
      command: 'sudo -n bash -s',
      stdin: [
        'set -e',
        'L=/var/log/msb-bot-install.log; R=/var/log/msb-bot-install.rc',
        'rm -f "$R"; install -m 600 /dev/null "$L"',
        'install -m 700 -o root -g root /tmp/msb-bot-install.sh /root/msb-bot-install.sh; rm -f /tmp/msb-bot-install.sh',
        'systemd-run --unit="msb-bot-install-$(date +%s)" --collect --quiet /bin/bash -c \'bash /root/msb-bot-install.sh >>/var/log/msb-bot-install.log 2>&1; echo $? >/var/log/msb-bot-install.rc; rm -f /root/msb-bot-install.sh\'',
        'echo MSB_INSTALL_STARTED',
      ].join('\n') + '\n',
      timeoutMs: 60000,
    });
    if (!start.ok) return { ok: false, stdout: start.stdout || '', stderr: start.stderr || 'install start failed' };
    const deadline = Date.now() + timeoutMs;
    let last = '';
    while (Date.now() < deadline) {
      const poll = await runner.run(intent.host, {
        port: intent.port,
        user,
        command: 'sudo -n bash -s',
        stdin: 'R=/var/log/msb-bot-install.rc; L=/var/log/msb-bot-install.log\n'
          + 'if [ -f "$R" ]; then echo "MSB_INSTALL_RC=$(cat "$R")"; grep -o -E "MSB_BOT_INSTALLED|MSB_BOT_NOT_RUNNING|BOT_TOKEN_MISSING|MSB_BIND_BUSY" "$L" | sort -u; tail -c 1500 "$L"; else echo MSB_INSTALL_RUNNING; fi\n',
        timeoutMs: 60000,
      });
      // Сбой опроса (сеть) — не провал установки: пробуем снова.
      if (poll.ok && !String(poll.stdout || '').includes('MSB_INSTALL_RUNNING')) {
        last = String(poll.stdout || '');
        const rc = /MSB_INSTALL_RC=(\d+)/.exec(last);
        return { ok: !rc || rc[1] === '0', stdout: last, stderr: '' };
      }
      await new Promise((resolve) => setTimeout(resolve, installPollMs));
    }
    return { ok: false, timedOut: true, stdout: last, stderr: '' };
  }

  async function machineSize() {
    if (!jobs) {
      return {
        memoryMb: Number(config.hoster.netangelsMinMemoryMb || 1400),
        diskGb: Number(config.hoster.netangelsDisk),
        hetznerType: config.hoster.serverType,
        digitaloceanSize: config.hoster.digitaloceanSize,
      };
    }
    return vmSize(await jobs.readNumbers());
  }

  async function settleLinked(intentId) {
    if (!jobs?.listLinked) return;
    const intent = await intents.get(intentId);
    if (!intent) return;
    const linked = await jobs.listLinked(intentId);
    for (const job of linked) {
      if (intent.status === 'done') await jobs.complete(job.id, { intent_id: intentId });
      else if (intent.status === 'failed') await jobs.fail(job.id, intent.error || 'failed');
    }
  }

  async function tick() {
    if (busy || !runner) return;
    busy = true;
    try {
      if (jobs && clients) {
        await driveJobs({
          jobs,
          intents,
          clients,
          actorId: Number(config.adminIds?.[0]) || 0,
        });
      }
      const pending = intents.listRunnable
        ? await intents.listRunnable(new Date(now()), 5)
        : await intents.listPending(5);
      const job = pending.find((i) => i.status === 'queued' || i.status === 'awaiting_ssh');
      if (!job) return;
      if (!job.host && job.type !== 'system_setup' && job.type !== 'server_delete') return;
      await processIntent(job.id);
      await settleLinked(job.id);
    } finally {
      busy = false;
    }
  }

  // Экспоненциальная пауза между повторами SSH: 15 с, 30 с, … до 15 мин.
  function retryAt(attempts) {
    const ms = Math.min(15000 * (2 ** Math.max(0, attempts - 1)), 15 * 60 * 1000);
    return new Date(now() + ms).toISOString();
  }

  async function deferIntent(intent, error) {
    const attempts = Number(intent.attempts || 0) + 1;
    await intents.setStatus(intent.id, 'awaiting_ssh', { error, attempts, next_attempt_at: retryAt(attempts) });
    if (intent.installation_id && clients) {
      await clients.updateInstallation(intent.installation_id, { error });
    }
  }

  async function enqueue(intentId) {
    await intents.setStatus(intentId, 'queued', { next_attempt_at: null });
    // immediate attempt
    setTimeout(() => { tick().catch(() => {}); }, 100);
  }

  async function adoptKnownHost(intent) {
    if (!clients || !intent.host || !intent.installation_id) return;
    const current = await clients.getInstallation(intent.installation_id);
    // Заказы сайта без владельца в Telegram не сливаем с чужими записями того же адреса и не удаляем.
    if (!current || current.origin === 'site' || current.owner_tg_user_id == null) return;
    const known = await clients.findByHost(intent.host, current.owner_tg_user_id);
    if (!known || known.id === intent.installation_id) return;
    if (known.origin === 'site' || known.owner_tg_user_id !== current.owner_tg_user_id) return;
    const token = secretBox?.peek(intent.installation_id);
    if (token) {
      secretBox.put(known.id, token);
      secretBox.drop(intent.installation_id);
    }
    await clients.updateInstallation(known.id, {
      host: intent.host,
      port: intent.port || known.port,
      provider: current?.provider || known.provider,
      provider_server_id: current?.provider_server_id || intent.provider_server_id || known.provider_server_id,
      name: current?.name || known.name,
      status: 'creating',
      error: null,
    });
    await clients.removeInstallation(intent.installation_id);
    intent.installation_id = known.id;
    await intents.save(intent);
    await intents.appendLog(intent.id, `known server ${known.id}`);
  }

  async function failSetup(intent, error, secret) {
    const safe = redact(error, [secret].filter(Boolean)).slice(0, 300);
    await intents.setStatus(intent.id, 'failed', { error: safe });
    if (intent.installation_id && clients) {
      await clients.updateInstallation(intent.installation_id, { status: 'failed', error: safe });
    }
  }

  // Запись токена бота: сразу после настройки msb-admin SSH бывает недоступен несколько секунд (sshd перезапускается),
  // поэтому до 3 попыток с паузой. Причина последней неудачи — в журнал (без токена: он идёт через stdin).
  async function writeBotToken(intent, botToken) {
    let last = '';
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const result = await writeBotTokenOnce(intent, botToken);
      if (result.ok) return true;
      last = redact(String(result.reason || '').trim(), [botToken]).slice(-200);
      if (intent.id) await intents.appendLog(intent.id, 'bot token write attempt ' + attempt + ' failed: ' + (last || 'no output')).catch(() => {});
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, tokenRetryMs));
    }
    return false;
  }

  async function writeBotTokenOnce(intent, botToken) {
    const user = intent.ssh_user || 'root';
    const command = user === 'root'
      ? 'umask 077; cat > /root/bot-default.env'
      : 'umask 077; sudo -n tee /root/bot-default.env >/dev/null';
    const run = await runner.run(intent.host, {
      port: intent.port,
      user,
      command,
      stdin: `BOT_TOKEN=${botToken}\n`,
      timeoutMs: 30000,
    });
    if (!run.ok) return { ok: false, reason: run.stderr || run.code };
    const chmod = user === 'root'
      ? 'chmod 600 /root/bot-default.env'
      : 'sudo -n chmod 600 /root/bot-default.env';
    const mode = await runner.run(intent.host, {
      port: intent.port,
      user,
      command: chmod,
      timeoutMs: 15000,
    });
    return mode.ok ? { ok: true } : { ok: false, reason: 'chmod: ' + (mode.stderr || mode.code) };
  }

  async function setupSystem(intent) {
    const action = nextSetupAction(intent);
    if (action === 'need_host') {
      await failSetup(intent, 'need_host');
      return;
    }
    let platformToken = null;
    let hosterProvider = null;
    if (action === 'create' || action === 'refresh') {
      const account = intent.platform_account_id && intent.platform_account_id !== 'install-secret' && clients
        ? await clients.getPlatformAccount(intent.tg_user_id, intent.platform_account_id)
        : null;
      const secret = intent.platform_account_id === 'install-secret'
        ? await readInstallSecret(config.dataDir, intent.installation_id)
        : null;
      const platform = intent.platform_account_id === POOL_PLATFORM_ACCOUNT && poolPlatform
        ? await poolPlatform()
        : null;
      const resolved = resolveHoster({ platformAccountId: intent.platform_account_id, account, secret, platform });
      if (!resolved) {
        await failSetup(intent, 'no_platform_token');
        return;
      }
      if (resolved.provider !== 'hetzner' && resolved.provider !== 'netangels' && resolved.provider !== 'digitalocean') {
        await failSetup(intent, 'unsupported_hoster', resolved.token);
        return;
      }
      platformToken = resolved.token;
      hosterProvider = resolved.provider;
    }
    try {
      if (action === 'create') {
        const name = `msb-${String(intent.id).replace(/^intent_/, '').slice(0, 12)}`;
        const onServer = async (server) => {
          intent.provider_server_id = server.serverId;
          if (server.ipv4) intent.host = server.ipv4;
          await intents.save(intent);
          if (intent.installation_id && clients) {
            await clients.updateInstallation(intent.installation_id, {
              provider: hosterProvider,
              provider_server_id: server.serverId,
              host: server.ipv4 || null,
              name: server.name,
            });
          }
        };
        const size = await machineSize();
        const created = hosterProvider === 'netangels'
          ? await createNetangelsServer({
            token: platformToken,
            name,
            publicKey: pubKey,
            tariff: config.hoster.netangelsTariff,
            image: config.hoster.netangelsImage,
            diskSize: size.diskGb,
            onServer,
          })
          : hosterProvider === 'digitalocean'
            ? await createDigitalOceanServer({
              token: platformToken,
              name,
              publicKey: pubKey,
              size: size.digitaloceanSize || config.hoster.digitaloceanSize,
              image: config.hoster.digitaloceanImage,
              region: config.hoster.digitaloceanRegion,
              onServer,
            })
            : await createHetznerServer({
              token: platformToken,
              name,
              publicKey: pubKey,
              serverType: size.hetznerType || config.hoster.serverType,
              image: config.hoster.image,
              location: config.hoster.location,
              onServer,
            });
        intent.host = created.ipv4;
        intent.provider_server_id = created.serverId;
        await intents.save(intent);
      } else if (action === 'refresh') {
        const server = hosterProvider === 'netangels'
          ? await getNetangelsServer({
            token: platformToken,
            serverId: intent.provider_server_id,
          })
          : hosterProvider === 'digitalocean'
            ? await getDigitalOceanServer({
              token: platformToken,
              serverId: intent.provider_server_id,
            })
            : await getHetznerServer({
              token: platformToken,
              serverId: intent.provider_server_id,
            });
        if (!server.ipv4) {
          const attempts = Number(intent.attempts || 0) + 1;
          await intents.setStatus(intent.id, 'queued', { error: 'no_ipv4', attempts, next_attempt_at: retryAt(attempts) });
          return;
        }
        intent.host = server.ipv4;
        await intents.save(intent);
        if (intent.installation_id && clients) {
          await clients.updateInstallation(intent.installation_id, { host: server.ipv4, provider: hosterProvider });
        }
      }

      if (!intent.host) {
        await failSetup(intent, 'no_host', platformToken);
        return;
      }
      await adoptKnownHost(intent);

      await intents.setStatus(intent.id, 'probing');
      const user = intent.ssh_user || 'root';
      await intents.appendLog(intent.id, `SSH probe ${user}@${intent.host}:${intent.port}`);
      const probe = await runner.probe(intent.host, { port: intent.port, user });
      if (!probe.ok || !probe.stdout.includes('MSB_SSH_OK')) {
        await deferIntent(intent, 'ssh_probe_failed');
        await intents.appendLog(intent.id, 'ssh probe failed');
        return;
      }
      if (intent.attempts || intent.next_attempt_at) {
        await intents.setStatus(intent.id, 'probing', { attempts: 0, next_attempt_at: null, error: null });
        intent.attempts = 0;
        intent.next_attempt_at = null;
        if (intent.installation_id && clients) await clients.updateInstallation(intent.installation_id, { error: null });
      }

      if (hosterProvider === 'netangels') {
        const ladder = String(config.hoster.netangelsUpgrade || '')
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean);
        const minMb = memoryFloorMb((await machineSize()).memoryMb);
        const mb = await fitNetangelsMemory({
          token: platformToken,
          serverId: intent.provider_server_id,
          ladder,
          minMb,
          readMb: () => readRemoteMemoryMb(runner, intent.host, intent.port),
          waitReady: async (previous) => {
            const deadline = Date.now() + 180000;
            while (Date.now() < deadline) {
              await new Promise((resolve) => setTimeout(resolve, 8000));
              const again = await runner.probe(intent.host, { port: intent.port, user: 'root' });
              if (!again.ok || !again.stdout.includes('MSB_SSH_OK')) continue;
              const now = await readRemoteMemoryMb(runner, intent.host, intent.port);
              if (now > 0 && now !== previous) return;
            }
          },
        });
        await intents.appendLog(intent.id, `memory ${mb}MB`);
        if (mb < minMb) {
          await failSetup(intent, 'memory_too_small', platformToken);
          return;
        }
        const forward = parseForward(config.hoster.telegram?.forward);
        if (forward && config.hoster.telegram?.forwardSsh) {
          await allowTelegramForward({
            sshHost: config.hoster.telegram.forwardSsh,
            clientIp: intent.host,
            listenPort: forward.port,
          });
          await intents.appendLog(intent.id, 'telegram forward allowed');
        }
        const tg = await runner.run(intent.host, {
          port: intent.port,
          user: 'root',
          command: 'bash -s',
          stdin: buildTelegramEgressScript(config.hoster.telegram),
          timeoutMs: 180000,
        });
        if (!(tg.stdout || '').includes('MSB_TG_OK')) {
          await intents.appendLog(
            intent.id,
            redact(String(tg.stderr || tg.stdout || 'telegram unreachable'), [
              platformToken,
              config.hoster.telegram?.privateKey,
            ]).slice(0, 300),
          );
          if (!(await telegramUnreachableIsWarning({ intent, isTestInstallation, intents, clients }))) {
            await failSetup(intent, 'telegram_unreachable', platformToken);
            return;
          }
        } else {
          await intents.appendLog(intent.id, 'telegram reachable');
        }
      } else {
        // Свой сервер клиента или пул: без доступа к api.telegram.org бот стоял бы молча.
        const tgCheck = await runner.run(intent.host, {
          port: intent.port,
          user,
          command: "curl -fsS -o /dev/null --max-time 12 https://api.telegram.org/ && echo MSB_TG_OK || echo MSB_TG_FAIL",
          timeoutMs: 30000,
        });
        if ((tgCheck.stdout || '').includes('MSB_TG_FAIL')) {
          await intents.appendLog(intent.id, 'telegram unreachable');
          if (!(await telegramUnreachableIsWarning({ intent, isTestInstallation, intents, clients }))) {
            await failSetup(intent, 'telegram_unreachable', platformToken);
            return;
          }
        }
        await intents.appendLog(intent.id, (tgCheck.stdout || '').includes('MSB_TG_OK') ? 'telegram reachable' : 'telegram check skipped');
      }

      const botToken = secretBox?.peek(intent.installation_id) || null;
      if (botToken) {
        const wrote = await writeBotToken(intent, botToken);
        if (!wrote) {
          await intents.appendLog(intent.id, 'bot token write failed');
          await deferIntent(intent, 'bot_token_write_failed');
          return;
        }
        secretBox.drop(intent.installation_id);
        await intents.appendLog(intent.id, 'bot token written on server');
      }

      const command = user === 'root' ? 'bash -s' : 'sudo -n bash -s';
      const run = await runner.run(intent.host, {
        port: intent.port,
        user,
        command,
        stdin: buildAdminBootstrapScript(pubKey),
        timeoutMs: 120000,
      });
      if (!run.ok || !(run.stdout || '').includes('MSB_ADMIN_READY')) {
        await intents.appendLog(intent.id, redact(run.stderr || run.stdout || 'admin bootstrap failed', [platformToken]).slice(0, 500));
        await failSetup(intent, 'admin_bootstrap_failed', platformToken);
        return;
      }
      let migratedFrom = null;
      let iiaBackup = null;
      let backupSkipped = false;
      if (intent.migrate_from === 'iia') {
        const migrated = await runner.run(intent.host, {
          port: intent.port,
          user,
          command,
          stdin: buildIiaMigrationScript({ skipBackup: intent.skip_iia_backup === true }),
          timeoutMs: 300000,
        });
        const out = migrated.stdout || '';
        const space = parseBackupSpace(out);
        if (space) {
          await intents.setStatus(intent.id, 'awaiting_backup_confirm', {
            error: null,
            result: { backup_need: space.need, backup_free: space.free },
          });
          if (intent.installation_id && clients) {
            await clients.updateInstallation(intent.installation_id, {
              host: intent.host,
              status: 'need_backup_confirm',
              error: null,
              admin_key_installed: true,
            });
          }
          await intents.appendLog(intent.id, `backup needs confirmation need=${space.need} free=${space.free}`);
          return;
        }
        if (!migrated.ok || (!out.includes('IIA_MIGRATED') && !out.includes('IIA_MIGRATED_ALREADY'))) {
          await intents.appendLog(intent.id, redact(migrated.stderr || out || 'iia migration failed', [platformToken]).slice(0, 500));
          const reason = out.includes('IIA_NOT_FOUND')
            ? 'iia_not_found'
            : out.includes('IIA_MSB_EXISTS')
              ? 'msb_exists'
              : out.includes('IIA_COPY_SPACE')
                ? 'iia_copy_space'
                : 'iia_migration_failed';
          await failSetup(intent, reason, platformToken);
          return;
        }
        migratedFrom = 'iia';
        iiaBackup = parseBackupPath(out);
        backupSkipped = out.includes('IIA_BACKUP_SKIPPED');
        await intents.appendLog(
          intent.id,
          out.includes('IIA_MIGRATED_ALREADY')
            ? 'iia already migrated'
            : iiaBackup
              ? `iia backup ${iiaBackup}`
              : 'iia data copied without backup',
        );
      }
      if (!config.updatesBaseUrl) {
        await intents.appendLog(intent.id, 'updates url is not configured');
        await failSetup(intent, 'updates_url_missing', platformToken);
        return;
      }
      const installation = intent.installation_id && clients
        ? await clients.getInstallation(intent.installation_id)
        : null;
      const adminId = installation?.origin === 'setup' ? installation.owner_tg_user_id : null;
      let updatesToken = '';
      if (jobs && intent.installation_id) {
        updatesToken = (await jobs.issueToken(intent.installation_id)).token;
      }
      if (installation?.seat_user) {
        const size = await machineSize();
        const seatRun = await runner.run(intent.host, {
          port: intent.port,
          user,
          command,
          stdin: buildSeatScript({
            user: installation.seat_user,
            memoryMb: size.memoryMb,
            diskGb: size.diskGb,
          }),
          timeoutMs: 30000,
        });
        if (!seatRun.ok || !(seatRun.stdout || '').includes('MSB_SEAT_READY')) {
          await failSetup(intent, 'seat_failed', platformToken);
          return;
        }
      }
      const urlRun = await runner.run(intent.host, {
        port: intent.port,
        user,
        command,
        stdin: buildUpdatesUrlScript(config.updatesBaseUrl, adminId, updatesToken, installation?.seat_user),
        timeoutMs: 30000,
      });
      if (!urlRun.ok || !(urlRun.stdout || '').includes('MSB_UPDATES_URL_SET')) {
        await intents.appendLog(intent.id, 'updates url was not written');
        await failSetup(intent, 'updates_url_failed', platformToken);
        return;
      }
      if (intent.installation_id && clients) {
        await clients.updateInstallation(intent.installation_id, {
          host: intent.host,
          provider_server_id: intent.provider_server_id || null,
          status: 'ready',
          error: null,
          admin_key_installed: true,
          migrated_from: migratedFrom,
          iia_backup: iiaBackup,
          backup_skipped: backupSkipped,
        });
      }
      await intents.setStatus(intent.id, 'done', { error: null, host: intent.host });
      await intents.appendLog(intent.id, `msb-admin ready @ ${intent.host}`);
      if (onSystemReady && intent.installation_id) {
        try { await onSystemReady(intent.installation_id); } catch { /* карточка останется creating, повтор придёт со sync */ }
      }
    } catch (err) {
      await failSetup(intent, err.message || 'setup_failed', platformToken);
    }
  }

  async function dropAdminKey(installationId) {
    if (!clients || !runner) return { ok: false, error: 'not_ready' };
    const rec = await clients.getInstallation(installationId);
    if (!rec?.host) return { ok: false, error: 'no_host' };
    const run = await runner.run(rec.host, {
      port: rec.port || 22,
      user: 'msb-admin',
      command: 'bash -s',
      stdin: buildDropAdminKeyScript(pubKey),
      timeoutMs: 30000,
    });
    if (!run.ok || !(run.stdout || '').includes('MSB_ADMIN_KEY_REMOVED')) {
      return { ok: false, error: 'drop_failed' };
    }
    await clients.updateInstallation(rec.id, { admin_key_installed: false });
    return { ok: true };
  }

  async function installBot(intent) {
    const mode = intent.reinstall === 'keep' || intent.reinstall === 'wipe' ? intent.reinstall : 'install';
    let botToken = secretBox?.peek(intent.installation_id) || null;
    const saved = intent.installation_id ? await readInstallSecret(config.dataDir, intent.installation_id) : null;
    if (!botToken) botToken = saved?.bot_token || null;
    const owner = Number(intent.admin_tg_user_id);
    const ownerKnown = Number.isSafeInteger(owner) && owner > 0;
    // Без ID владельца бот ставится с одноразовым токеном привязки: админом станет тот, кто запустит его по ссылке.
    const claimToken = ownerKnown ? null : (saved?.admin_claim || null);
    if (mode !== 'keep' && !botToken) {
      await intents.setStatus(intent.id, 'failed', { error: 'bot_token_missing' });
      return;
    }
    if (mode !== 'keep' && !ownerKnown && !claimToken) {
      await intents.setStatus(intent.id, 'failed', { error: 'admin_id_missing' });
      return;
    }
    const snapshot = path.join(config.dataDir, 'bootstrap-snapshot.tar.gz');
    try {
      await fsp.access(snapshot);
    } catch {
      await intents.appendLog(intent.id, 'bootstrap snapshot is missing');
      await intents.setStatus(intent.id, 'failed', { error: 'snapshot_missing' });
      return;
    }
    if (!intent.host) {
      await intents.setStatus(intent.id, 'failed', { error: 'no_host' });
      return;
    }
    const installed = intent.installation_id && clients
      ? await clients.getInstallation(intent.installation_id)
      : null;
    const user = hubLogin(installed || { ssh_user: intent.ssh_user, admin_key_installed: false });
    if (mode !== 'keep') {
    const wrote = await writeBotToken({ ...intent, ssh_user: user }, botToken);
    secretBox?.drop(intent.installation_id);
    if (!wrote) {
      await intents.setStatus(intent.id, 'failed', { error: 'bot_token_write_failed' });
      if (intent.installation_id && clients) {
        await clients.updateInstallation(intent.installation_id, { error: 'bot_token_write_failed' });
      }
      return;
    }
    }
    await intents.appendLog(intent.id, `upload snapshot ${user}@${intent.host} ${mode}`);
    let uploaded = { ok: false, stderr: '' };
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      uploaded = await runner.uploadFile(intent.host, {
        port: intent.port,
        user,
      }, snapshot, '/tmp/msb-bootstrap.tar.gz');
      if (uploaded.ok) break;
      await intents.appendLog(intent.id, `upload attempt ${attempt} failed`);
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
    if (!uploaded.ok) {
      await intents.appendLog(intent.id, String(uploaded.stderr || 'upload failed').slice(0, 500));
      await intents.setStatus(intent.id, 'failed', { error: 'snapshot_upload_failed' });
      return;
    }
    // Установка идёт на VM отдельно (systemd-run): обрыв SSH-сессии больше не роняет её.
    // Портал короткими вызовами опрашивает код возврата и хвост журнала.
    const run = await runDetachedInstall(intent, user,
      buildBotInstallScript(ownerKnown ? owner : null, { mode, seatUser: installed?.seat_user, claimToken }),
      1800000);
    const out = run.stdout || '';
    if (!run.ok || !out.includes('MSB_BOT_INSTALLED')) {
      const reason = run.timedOut ? 'bot_install_timeout' : out.includes('BOT_TOKEN_MISSING')
        ? 'bot_token_missing'
        : out.includes('MSB_BOT_NOT_RUNNING')
          ? 'bot_not_running'
          : out.includes('MSB_BIND_BUSY')
            ? 'bind_busy'
            : 'bot_install_failed';
      // В журнал — хвост вывода: причина падения в конце, а не в начале apt/npm.
      const secrets = [botToken, claimToken].filter(Boolean);
      const tail = [redact(out, secrets).trim().slice(-1100), redact(String(run.stderr || ''), secrets).trim().slice(-400)]
        .filter(Boolean).join('\n--- stderr ---\n');
      await intents.appendLog(intent.id, (tail || reason).slice(-1500));
      await intents.setStatus(intent.id, 'failed', { error: reason });
      if (intent.installation_id && clients) {
        // Задание сброшено: повтор (новый токен бота, действие CRM) ставит bot_install заново.
        const failedRec = await clients.getInstallation(intent.installation_id);
        await clients.updateInstallation(intent.installation_id, {
          bot_installed: false,
          bot_job_id: null,
          error: reason,
          ...(failedRec?.origin === 'site' ? { status: 'failed' } : {}),
        });
      }
      return;
    }
    if (intent.installation_id && clients) {
      await clients.updateInstallation(intent.installation_id, {
        bot_installed: true,
        bot_unit: installed?.seat_user ? `msb-seat@${installed.seat_user}` : 'msb-bot@default',
        ...(Number.isSafeInteger(owner) && owner > 0 ? { admin_tg_user_id: owner } : {}),
        ...(installed?.status === 'awaiting_bot_token' ? { status: 'ready' } : {}),
        ...(claimToken ? { admin_claim_pending: true } : {}),
        error: null,
      });
    }
    await intents.setStatus(intent.id, 'done', { error: null, host: intent.host });
    await intents.appendLog(intent.id, `msb-bot@default active @ ${intent.host}`);
    if (onBotReady && intent.installation_id) {
      try { await onBotReady(intent.installation_id); } catch { /* срок включит следующий проход */ }
    }
  }

  // Доступ к модели «Максимума»: ключ из секрета установки пишется в .env бота (0600) и бот перезапускается.
  // Значение идёт только во входной поток SSH и в журнал не попадает.
  async function deliverModel(installationId) {
    if (!clients || !runner) return { ok: false, error: 'not_ready' };
    const rec = await clients.getInstallation(installationId);
    if (!rec?.host) return { ok: false, error: 'no_host' };
    const secret = await readInstallSecret(config.dataDir, installationId);
    const value = String(secret?.model_token || '').trim();
    if (!value) return { ok: false, error: 'model_missing' };
    const key = modelEnvKey(secret?.model_provider, secret?.model_env);
    if (!key) return { ok: false, error: 'model_provider_unknown' };
    let script;
    try {
      script = buildModelEnvScript(key, value, rec.seat_user);
    } catch {
      return { ok: false, error: 'model_value_rejected' };
    }
    const run = await runner.run(rec.host, {
      port: rec.port || 22,
      user: hubLogin(rec),
      command: 'sudo -n bash -s',
      stdin: script,
      timeoutMs: 60000,
    });
    if (!run.ok || !(run.stdout || '').includes('MSB_MODEL_SET')) return { ok: false, error: 'model_delivery_failed' };
    return { ok: true, key };
  }

  async function setBotToken(installationId, botToken) {
    if (!clients || !runner) return { ok: false, error: 'not_ready' };
    const rec = await clients.getInstallation(installationId);
    if (!rec?.host) return { ok: false, error: 'no_host' };
    const user = hubLogin(rec);
    const wrote = await writeBotToken({
      host: rec.host,
      port: rec.port || 22,
      ssh_user: user,
    }, botToken);
    if (!wrote) return { ok: false, error: 'bot_token_write_failed' };
    const run = await runner.run(rec.host, {
      port: rec.port || 22,
      user,
      command: 'sudo -n bash -s',
      stdin: buildApplyBotTokenScript(rec.seat_user),
      timeoutMs: 60000,
    });
    if (!run.ok || !(run.stdout || '').includes('MSB_BOT_TOKEN_SET')) {
      return { ok: false, error: 'bot_token_apply_failed' };
    }
    return { ok: true };
  }

  async function setAdminId(installationId, ownerId) {
    if (!clients || !runner) return { ok: false, error: 'not_ready' };
    const owner = Number(ownerId);
    if (!Number.isSafeInteger(owner) || owner <= 0) return { ok: false, error: 'bad_admin' };
    const rec = await clients.getInstallation(installationId);
    if (!rec?.host) return { ok: false, error: 'no_host' };
    const run = await runner.run(rec.host, {
      port: rec.port || 22,
      user: hubLogin(rec),
      command: 'sudo -n bash -s',
      stdin: buildSetAdminScript(owner, rec.seat_user),
      timeoutMs: 60000,
    });
    if (!run.ok || !(run.stdout || '').includes('MSB_ADMIN_ID_SET')) {
      return { ok: false, error: 'admin_id_failed' };
    }
    await clients.updateInstallation(rec.id, { admin_tg_user_id: owner, error: null });
    return { ok: true };
  }

  async function removeBot(installationId) {
    if (!clients || !runner) return { ok: false, error: 'not_ready' };
    const rec = await clients.getInstallation(installationId);
    if (!rec?.host) return { ok: false, error: 'no_host' };
    const run = await runner.run(rec.host, {
      port: rec.port || 22,
      user: hubLogin(rec),
      command: 'sudo -n bash -s',
      stdin: buildBotRemoveScript(),
      timeoutMs: 60000,
    });
    if (!run.ok || !(run.stdout || '').includes('MSB_BOT_REMOVED')) {
      return { ok: false, error: 'bot_remove_failed', detail: String(run.stderr || run.stdout || '').slice(0, 300) };
    }
    await clients.updateInstallation(rec.id, { bot_installed: false, error: null });
    return { ok: true };
  }

  function sudoRun(rec) {
    return async (script) => {
      const primary = hubLogin(rec);
      const first = await runner.run(rec.host, {
        port: rec.port || 22,
        user: primary,
        command: 'sudo -n bash -s',
        stdin: script,
        timeoutMs: 90000,
      });
      if (!first?.ok && rec.admin_key_installed === true && rec.ssh_user && rec.ssh_user !== primary) {
        const fallback = await runner.run(rec.host, {
          port: rec.port || 22,
          user: rec.ssh_user,
          command: 'sudo -n bash -s',
          stdin: script,
          timeoutMs: 90000,
        });
        if (fallback?.ok) return fallback;
      }
      return first;
    };
  }

  // Авторизации агентов из хранилища владельца: в HOME пользователя установки (общий для её ботов).
  async function deliverAgentAuth(installationId, slots) {
    if (!clients || !runner || !agentAuth) return { ok: false, error: 'not_ready' };
    const rec = await clients.getInstallation(installationId);
    if (!rec?.host) return { ok: false, error: 'no_host' };
    return deliverAuthSlots({ store: agentAuth, slots, seatUser: rec.seat_user, run: sudoRun(rec), host: rec.host });
  }

  // Возврат авторизаций с сервера в хранилище (свежие токены, без сессий) и очистка сервера.
  async function pullAgentAuth(installationId, { force = false } = {}) {
    if (!agentAuth) return { ok: true, returned: [], dirty: [] };
    const rec = clients ? await clients.getInstallation(installationId) : null;
    const run = rec?.host && runner ? sudoRun(rec) : null;
    return pullAuthSlots({ store: agentAuth, installationId, seatUser: rec?.seat_user, run, force });
  }

  async function platformAccountFor(rec) {
    return rec.platform_account_id === POOL_PLATFORM_ACCOUNT
      ? (poolPlatform ? await poolPlatform() : null)
      : rec.platform_account_id
        ? await clients.getPlatformAccount(rec.owner_tg_user_id, rec.platform_account_id)
          || await clients.findPlatformAccount(rec.platform_account_id)
        : null;
  }

  // «Проверить сервер» из CRM: ВМ у хостера (если привязан) и/или SSH-проверка хоста и бота.
  async function checkServer(installationId, { getters } = {}) {
    if (!clients) return { ok: false, error: 'not_ready' };
    const rec = await clients.getInstallation(installationId);
    if (!rec) return { ok: false, error: 'unknown_installation' };
    if (!rec.provider_server_id && !rec.host) return { ok: false, error: 'no_server' };
    if (!rec.provider_server_id) {
      if (!runner) return { ok: false, error: 'ssh_unavailable' };
      return checkSshServer({ rec, run: (host, opts) => runner.run(host, opts), clients });
    }
    const account = await platformAccountFor(rec);
    const hoster = await checkHosterServer({ rec, account, clients, ...(getters ? { getters } : {}) });
    if (!hoster?.ok) return hoster;
    if (hoster.exists && rec.host && runner) {
      const sshRes = await checkSshServer({
        rec,
        run: (host, opts) => runner.run(host, opts),
        clients,
        persist: false,
      });
      if (sshRes?.ok && sshRes.ssh) {
        await clients.updateInstallation(rec.id, { server_check: sshRes.ssh });
        return { ...hoster, mode: 'hoster+ssh', reachable: sshRes.reachable, ssh: sshRes.ssh };
      }
    }
    return { ...hoster, mode: 'hoster' };
  }

  async function deleteServer(installationId, { force = false } = {}) {
    if (!clients) return { ok: false, error: 'not_ready' };
    const rec = await clients.getInstallation(installationId);
    if (!rec) return { ok: false, error: 'unknown_installation' };
    if (!rec.provider_server_id) return { ok: false, error: 'no_server' };
    // Сначала авторизации агентов возвращаются в хранилище, только потом сервер удаляется у хостера.
    const pulled = await pullAgentAuth(installationId, { force });
    if (!pulled.ok) return { ok: false, error: pulled.error || 'auth_pull_failed' };
    const account = await platformAccountFor(rec);
    if (!account?.token) return { ok: false, error: 'no_platform_token' };
    const provider = account.provider || rec.provider;
    try {
      if (provider === 'netangels') {
        await deleteNetangelsServer({ token: account.token, serverId: rec.provider_server_id });
      } else if (provider === 'hetzner') {
        await deleteHetznerServer({ token: account.token, serverId: rec.provider_server_id });
      } else if (provider === 'digitalocean') {
        await deleteDigitalOceanServer({ token: account.token, serverId: rec.provider_server_id });
      } else {
        return { ok: false, error: 'unsupported_hoster' };
      }
    } catch (err) {
      return { ok: false, error: redact(err.message || 'server_delete_failed', [account.token]).slice(0, 300) };
    }
    if (provider === 'netangels' && rec.host && config.hoster?.telegram?.forwardSsh) {
      const forward = parseForward(config.hoster.telegram.forward);
      if (forward) {
        try {
          await revokeTelegramForward({
            sshHost: config.hoster.telegram.forwardSsh,
            clientIp: rec.host,
            listenPort: forward.port,
          });
        } catch (err) {
          await clients.updateInstallation(rec.id, {
            status: 'deleted',
            bot_installed: false,
            error: redact(err.message || 'forward_revoke_failed', [account.token]).slice(0, 300),
          });
          return { ok: true, forwardRevoked: false };
        }
      }
    }
    await clients.updateInstallation(rec.id, { status: 'deleted', bot_installed: false, error: null });
    return { ok: true, forwardRevoked: true };
  }


  // Версия core на сервере: updates/state.json → applied_core_version, иначе .puller-state.json.
  async function readCoreVersion(rec) {
    if (!rec?.host || !runner) return null;
    const script = buildCoreVersionProbe({ seatUser: rec.seat_user });
    const primary = hubLogin(rec);
    let res = await runner.run(rec.host, { port: rec.port || 22, user: primary, command: 'bash -s', stdin: script, timeoutMs: 20000 });
    if (!res?.ok && rec.admin_key_installed === true && rec.ssh_user && rec.ssh_user !== primary) {
      const fb = await runner.run(rec.host, { port: rec.port || 22, user: rec.ssh_user, command: 'bash -s', stdin: script, timeoutMs: 20000 });
      if (fb?.ok) res = fb;
    }
    if (!res?.ok) return null;
    const parsed = parseCoreVersionProbe(res.stdout);
    const patch = { core_version: parsed.version, core_present: parsed.present, core_checked_at: new Date(now()).toISOString() };
    if (clients) await clients.updateInstallation(rec.id, patch);
    return { ...parsed, checkedAt: patch.core_checked_at };
  }

  async function latestCoreVersion() {
    try { return (await releases?.getIndex?.('core'))?.latest || null; } catch { return null; }
  }

  // Лёгкое обновление бота до latest core: бандл из Портала → сервер, бэкап, замена, перезапуск, откат при ошибке.
  async function updateBot(intent) {
    const done = async (ok, error, lines = []) => {
      for (const line of lines) await intents.appendLog(intent.id, line);
      await intents.setStatus(intent.id, ok ? 'done' : 'failed', { error: ok ? null : error, host: intent.host });
    };
    if (!clients || !runner) return done(false, 'not_ready');
    const rec = intent.installation_id ? await clients.getInstallation(intent.installation_id) : null;
    if (!rec?.host) return done(false, 'no_host');
    if (rec.archived_at) return done(false, 'archived_readonly');
    if (!releases) return done(false, 'no_release');
    let bundle;
    try {
      bundle = await buildCoreBundle({ releases, dataDir: config.dataDir });
    } catch (err) {
      return done(false, err?.code === 'no_release' ? 'no_release' : 'bundle_failed', [String(err?.message || err).slice(0, 300)]);
    }
    try {
      const before = await readCoreVersion(rec).catch(() => null);
      await intents.appendLog(intent.id, 'Выпуск core ' + bundle.version + '; на сервере сейчас ' + (before?.version || 'версия неизвестна'));
      const user = hubLogin(rec);
      const remote = '/tmp/msb-core-update-' + String(intent.id).replace(/[^A-Za-z0-9_-]/g, '') + '.tar.gz';
      let uploaded = { ok: false };
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        uploaded = await runner.uploadFile(rec.host, { port: rec.port || 22, user }, bundle.tarPath, remote);
        if (uploaded.ok) break;
        await new Promise((resolve) => setTimeout(resolve, 5000));
      }
      if (!uploaded.ok) return done(false, 'bundle_upload_failed', [String(uploaded.stderr || 'upload failed').slice(0, 300)]);
      await intents.appendLog(intent.id, 'Выпуск загружен на ' + rec.host + ', запуск обновления');
      await intents.setStatus(intent.id, 'applying', {});
      const run = await runner.run(rec.host, {
        port: rec.port || 22,
        user,
        command: 'sudo -n bash -s',
        stdin: buildBotUpdateScript({ seatUser: rec.seat_user, version: bundle.version, bundle: remote }),
        timeoutMs: 900000,
      });
      const out = String(run.stdout || '');
      const lines = out.split(/\r?\n/).filter((l) => l.startsWith('MSB_LOG=') || l.startsWith('MSB_BACKUP=') || l.startsWith('MSB_ROLLBACK'))
        .map((l) => l.replace(/^MSB_LOG=/, '').slice(0, 500));
      const ok = Boolean(run.ok && out.includes('MSB_BOT_UPDATED=' + bundle.version));
      await readCoreVersion(rec).catch(() => null);
      if (ok) {
        await clients.updateInstallation(rec.id, { bot_installed: true, error: null });
        return done(true, null, [...lines, 'Бот обновлён до ' + bundle.version]);
      }
      const marker = ['MSB_BOT_NOT_INSTALLED', 'MSB_BUNDLE_MISSING', 'MSB_BUNDLE_BAD', 'MSB_EXTRACT_FAILED', 'MSB_NPM_FAILED', 'MSB_STATE_FAILED', 'MSB_RESTART_FAILED']
        .find((m) => out.includes(m));
      const error = marker ? marker.toLowerCase() : (run.timedOut ? 'bot_update_timeout' : 'bot_update_failed');
      const rolled = out.includes('MSB_ROLLBACK=');
      return done(false, error, [...lines, rolled ? 'Обновление не удалось, выполнен откат из бэкапа' : 'Обновление не удалось (' + error + ')',
        ...(marker ? [] : [String(run.stderr || '').slice(0, 300)])]);
    } finally {
      await bundle.cleanup().catch(() => {});
    }
  }

  async function processIntent(intentId) {
    const intent = await intents.get(intentId);
    if (!intent) return;
    if (intent.type === 'system_setup') {
      await setupSystem(intent);
      return;
    }
    if (intent.type === 'bot_install') {
      await installBot(intent);
      return;
    }
    if (intent.type === 'data_wipe') {
      const installed = intent.installation_id && clients
        ? await clients.getInstallation(intent.installation_id)
        : null;
      const user = hubLogin(installed || { ssh_user: intent.ssh_user, admin_key_installed: false });
      const run = await runner.run(intent.host, {
        port: intent.port,
        user,
        command: 'sudo -n bash -s',
        stdin: buildDataWipeScript(installed?.seat_user),
        timeoutMs: 60000,
      });
      const ok = Boolean(run.ok && (run.stdout || '').includes('MSB_DATA_WIPED'));
      await intents.setStatus(intent.id, ok ? 'done' : 'failed', {
        error: ok ? null : 'data_wipe_failed',
        host: intent.host,
      });
      return;
    }
    if (intent.type === 'server_recreate') {
      const removed = await deleteServer(intent.installation_id, { force: intent.force === true });
      if (!removed.ok) {
        await intents.setStatus(intent.id, 'failed', { error: removed.error || 'server_delete_failed' });
        return;
      }
      if (clients && intent.installation_id) {
        await clients.updateInstallation(intent.installation_id, {
          host: null,
          provider_server_id: null,
          status: 'creating',
          error: null,
        });
      }
      intent.type = 'system_setup';
      intent.host = null;
      intent.provider_server_id = null;
      await intents.save(intent);
      await setupSystem(intent);
      return;
    }
    if (intent.type === 'backup_restore') {
      const installed = intent.installation_id && clients
        ? await clients.getInstallation(intent.installation_id)
        : null;
      const home = installed?.seat_user ? `/home/${installed.seat_user}` : '/home/client';
      let script = '';
      try {
        script = buildBackupRestoreScript({
          kind: intent.backup_kind,
          storage: intent.backup_storage || 'local',
          stamp: intent.backup_stamp,
          home,
        });
      } catch {
        await intents.setStatus(intent.id, 'failed', { error: 'bad_restore' });
        return;
      }
      const run = await runner.run(intent.host, {
        port: intent.port,
        user: hubLogin(installed || { ssh_user: intent.ssh_user, admin_key_installed: false }),
        command: 'sudo -n bash -s',
        stdin: script,
        timeoutMs: 120000,
      });
      const ok = Boolean(run.ok && (run.stdout || '').includes('MSB_BACKUP_RESTORED'));
      await intents.setStatus(intent.id, ok ? 'done' : 'failed', {
        error: ok ? null : 'backup_restore_failed',
        host: intent.host,
      });
      return;
    }
    if (intent.type === 'bot_update') {
      await updateBot(intent);
      return;
    }
    if (intent.type === 'bot_remove') {
      const result = await removeBot(intent.installation_id);
      await intents.setStatus(intent.id, result.ok ? 'done' : 'failed', {
        error: result.ok ? null : result.error,
        host: intent.host,
      });
      if (!result.ok && result.detail) await intents.appendLog(intent.id, result.detail);
      return;
    }
    if (intent.type === 'server_delete') {
      const result = await deleteServer(intent.installation_id, { force: intent.force === true });
      await intents.setStatus(intent.id, result.ok ? 'done' : 'failed', {
        error: result.ok ? null : result.error,
        host: intent.host,
      });
      return;
    }
    if (intent.type === 'ext_overlay' || intent.type === 'empty_bot') {
      await intents.setStatus(intent.id, 'failed', { error: 'overlay_retired' });
      await intents.appendLog(intent.id, 'установка обвязки на существующий бот снята');
      return;
    }
    await intents.setStatus(intent.id, 'failed', { error: 'unsupported_install' });
  }

  async function runAdmin(installation, { command, stdin = null, timeoutMs = 120000 } = {}) {
    if (!runner || !command) return { ok: false, stderr: 'not_ready' };
    if (!installation?.host) return { ok: false, stderr: 'no_host' };
    return runner.run(installation.host, {
      port: installation.port || 22,
      user: hubLogin(installation),
      command,
      stdin,
      timeoutMs,
    });
  }

  return {
    start,
    enqueue,
    processIntent,
    getPublicKey,
    tick,
    dropAdminKey,
    setBotToken,
    setAdminId,
    deliverModel,
    deliverAgentAuth,
    pullAgentAuth,
    removeBot,
    deleteServer,
    checkServer,
    runAdmin,
    readCoreVersion,
    latestCoreVersion,
    updateBot,
  };
}
