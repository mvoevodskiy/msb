/**
 * Обслуживание установки и копии с Портала теми же действиями, что сервисное меню бота.
 * Вход: запись установки и функция SSH. Выход: статус, список, запуск, возврат, перезапуск.
 * Ключ облака уходит во stdin удалённой команды и в ответ не возвращается.
 * Команда сборки: [backup cli](../../../../.msb/bot/src/backup/cli.mjs).
 * Проверка: tests/installation-ops.test.mjs.
 */

export const BACKUP_CLI = '/home/client/.msb/bot/src/backup/cli.mjs';

const KINDS = new Set(['projects', 'workspace', 'bot']);
const STORAGES = new Set(['local', 'yandex', 'gdrive']);
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{6}Z$/;

export const RESTART_COMMAND = 'sudo -n bash -c \'shopt -s nullglob; n=0; for dir in /home/client/.msb/bots/*/; do id=$(basename "$dir"); [[ "$id" =~ ^[a-zA-Z0-9_-]{1,32}$ ]] || continue; [ -f "$dir.env" ] || continue; /usr/local/bin/bot-ctl.sh restart "$id"; n=$((n+1)); done; [ "$n" -ge 1 ]\'';

export const UNITS_COMMAND = 'systemctl list-units --type=service --all --no-legend --plain \'msb-bot@*\'';

function coded(code, message) {
  return Object.assign(new Error(message || code), { code });
}

function assertKind(kind) {
  if (!KINDS.has(kind)) throw coded('bad_kind', 'Неизвестный набор копии');
}

export function backupRemoteCommand(args) {
  const safe = args.map((arg) => {
    const text = String(arg);
    if (!/^[A-Za-z0-9:-]+$/.test(text)) throw coded('bad_arg', 'Некорректный параметр');
    return text;
  });
  return `sudo -n -u client env HOME=/home/client MSB_RUNTIME_PROFILE=msb node ${BACKUP_CLI} ${safe.join(' ')}`;
}

function clean(text) {
  const raw = String(text || '').replace(/\x1b\[[0-9;]*m/g, '').trim();
  if (!raw) return '';
  if (/bearer|oauth|refresh|client_secret|token|secret/i.test(raw)) return 'Не удалось. Доступ к хранилищу отклонён.';
  return raw.split('\n').filter(Boolean).slice(-2).join(' ').slice(0, 300);
}

function readRemote(result) {
  const lines = String(result?.stdout || '').trim().split('\n').filter(Boolean);
  let body = null;
  try { body = JSON.parse(lines.at(-1) || ''); } catch { body = null; }
  if (!result?.ok || !body?.ok) {
    throw coded('remote_failed', body?.error || clean(result?.stderr) || 'Команда на установке не выполнилась');
  }
  delete body.yandexToken;
  delete body.token;
  delete body.gdrive;
  return body;
}

export function parseUnits(stdout) {
  return String(stdout || '').split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
    const [unit, load, active, sub] = line.split(/\s+/);
    return { unit, load, active, sub };
  }).filter((item) => item.unit?.startsWith('msb-bot@'));
}

export function createInstallationOps({ run }) {
  async function remote(installation, args, stdin, timeoutMs) {
    const command = backupRemoteCommand(args);
    const result = await run(installation, { command, stdin: stdin ?? null, timeoutMs: timeoutMs || 120000 });
    return readRemote(result);
  }

  return {
    async status(installation) {
      return remote(installation, ['status']);
    },
    async list(installation, kind) {
      assertKind(kind);
      return remote(installation, ['list', kind], null, 180000);
    },
    async runBackup(installation, kind) {
      assertKind(kind);
      return remote(installation, ['run', kind], null, 600000);
    },
    async restore(installation, { kind, storage, stamp }) {
      assertKind(kind);
      if (!STORAGES.has(storage) || !STAMP.test(stamp)) throw coded('bad_copy', 'Такой копии нет');
      return remote(installation, ['restore', kind, storage, stamp], null, 600000);
    },
    async select(installation, id) {
      if (!STORAGES.has(id)) throw coded('bad_destination', 'Это хранилище недоступно');
      return remote(installation, ['select', id]);
    },
    async forget(installation, id) {
      if (id !== 'yandex' && id !== 'gdrive') throw coded('bad_destination', 'Это хранилище недоступно');
      return remote(installation, ['forget', id]);
    },
    async saveYandex(installation, token) {
      return remote(installation, ['save-yandex'], String(token || ''), 60000);
    },
    async saveGdrive(installation, text) {
      return remote(installation, ['save-gdrive'], String(text || ''), 60000);
    },
    async units(installation) {
      const result = await run(installation, { command: UNITS_COMMAND, stdin: null, timeoutMs: 20000 });
      if (!result?.ok) throw coded('remote_failed', clean(result?.stderr) || 'Службы установки не прочитаны');
      return parseUnits(result.stdout);
    },
    async restart(installation) {
      const result = await run(installation, { command: RESTART_COMMAND, stdin: null, timeoutMs: 120000 });
      if (!result?.ok) throw coded('remote_failed', clean(result?.stderr) || 'Перезапуск не выполнен');
      return { ok: true };
    },
  };
}
