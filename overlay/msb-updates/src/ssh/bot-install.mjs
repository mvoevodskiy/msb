// Установка и правка уже запущенного бота на настроенном сервере.
// Токен читается из /root/bot-default.env и в вывод не попадает.
// ADMIN_ID пишется в общий .env и в .env бота default. Остальные боты хранят своих пользователей.
// Смена токена и админа перезапускает только default. Установка кода перезапускает все каталоги.
// Проверка: tests/installer-clients.test.mjs.

function adminId(value) {
  const owner = Number(value);
  if (!Number.isSafeInteger(owner) || owner <= 0) {
    throw new Error('bad admin id');
  }
  return String(owner);
}

function seatOf(value) {
  const user = String(value || '');
  if (!user || user === 'client') return '';
  if (!/^[a-z][a-z0-9]{0,31}$/.test(user) || user === 'root' || user === 'msb-admin') {
    throw new Error('bad seat');
  }
  return user;
}

function upsertAdminPython(owner, home = '/home/client', user = 'client') {
  return `python3 - '${owner}' <<'PY'
import sys
from pathlib import Path
admin = sys.argv[1]
paths = [Path("${home}/.msb/.env"), Path("${home}/.msb/bots/default/.env")]
for path in paths:
    if not path.parent.is_dir():
        continue
    lines = path.read_text().splitlines() if path.exists() else []
    found = False
    out = []
    for line in lines:
        if line.startswith("ADMIN_ID="):
            out.append("ADMIN_ID=" + admin)
            found = True
        else:
            out.append(line)
    if not found:
        out.append("ADMIN_ID=" + admin)
    path.write_text("\\n".join(out) + "\\n")
PY
for f in ${home}/.msb/.env ${home}/.msb/bots/*/.env; do
  if [ -f "$f" ]; then
    chown ${user}:${user} "$f"
    chmod 600 "$f"
  fi
done
`;
}

function restartAllBotsShell() {
  return `if [ -f /etc/systemd/system/msb-bot@.service ]; then
  shopt -s nullglob
  for dir in /home/client/.msb/bots/*/; do
    id=$(basename "$dir")
    [[ "$id" =~ ^[a-zA-Z0-9_-]{1,32}$ ]] || continue
    [ -f "$dir.env" ] || continue
    systemctl restart "msb-bot@$id"
  done
fi
`;
}

function prepareTreeShell() {
  return `rm -rf /opt/msb-src
mkdir -p /opt/msb-src
tar -C /opt/msb-src -xzf /tmp/msb-bootstrap.tar.gz
src=/opt/msb-src
`;
}

function freshBotEnvShell() {
  return `token_file=/root/bot-default.env
if ! grep -q '^BOT_TOKEN=.\\+' "$token_file"; then
  echo BOT_TOKEN_MISSING
  exit 1
fi
dest=/root/msb-bot.env
umask 077
if [ -f "$src/bootstrap/env/bot.env.example" ]; then
  cp "$src/bootstrap/env/bot.env.example" "$dest"
else
  : >"$dest"
fi
token="$(grep '^BOT_TOKEN=' "$token_file" | tail -1)"
grep -v '^BOT_TOKEN=' "$dest" > "$dest.tmp" || true
printf '%s\\n' "$token" >> "$dest.tmp"
mv "$dest.tmp" "$dest"
chmod 600 "$dest"
`;
}

function wipeBotDataShell() {
  return `shopt -s nullglob
for dir in /home/client/.msb/bots/*/; do
  id=$(basename "$dir")
  systemctl stop "msb-bot@$id" || true
  if findmnt -n "\${dir}cwd" >/dev/null 2>&1; then
    umount "\${dir}cwd" || { echo MSB_BIND_BUSY; exit 1; }
  fi
done
rm -rf /home/client/.msb/bots
rm -f /home/client/.msb/state.json /home/client/.msb/.puller-state.json /home/client/.msb/.base-pulse.json
`;
}

function keepBotDataShell() {
  return `bak=$(mktemp -d)
if [ -f /home/client/.msb/.env ]; then cp -a /home/client/.msb/.env "$bak/shared.env"; fi
if [ -f /home/client/.msb/state.json ]; then cp -a /home/client/.msb/state.json "$bak/state.json"; fi
if [ -f /home/client/.msb/.puller-state.json ]; then cp -a /home/client/.msb/.puller-state.json "$bak/puller.json"; fi
mkdir -p "$bak/bots"
shopt -s nullglob
for envf in /home/client/.msb/bots/*/.env; do
  id=$(basename "$(dirname "$envf")")
  cp -a "$envf" "$bak/bots/$id.env"
done
found=0
if grep -q '^BOT_TOKEN=.\\+' /root/bot-default.env 2>/dev/null; then found=1; fi
for envf in /home/client/.msb/bots/*/.env; do
  if grep -q '^BOT_TOKEN=.\\+' "$envf"; then found=1; fi
done
if [ "$found" != 1 ]; then
  echo BOT_TOKEN_MISSING
  exit 1
fi
`;
}

function restoreBotDataShell() {
  return `if [ -f "$bak/shared.env" ]; then cp -a "$bak/shared.env" /home/client/.msb/.env; fi
if [ -f "$bak/state.json" ]; then cp -a "$bak/state.json" /home/client/.msb/state.json; fi
if [ -f "$bak/puller.json" ]; then cp -a "$bak/puller.json" /home/client/.msb/.puller-state.json; fi
shopt -s nullglob
for saved in "$bak/bots"/*.env; do
  id=$(basename "$saved" .env)
  mkdir -p "/home/client/.msb/bots/$id"
  cp -a "$saved" "/home/client/.msb/bots/$id/.env"
done
chown -R client:client /home/client/.msb/.env /home/client/.msb/bots /home/client/.msb/state.json 2>/dev/null || true
chmod 600 /home/client/.msb/.env /home/client/.msb/bots/*/.env 2>/dev/null || true
rm -rf "$bak"
`;
}

export function buildBotInstallScript(ownerId, options = {}) {
  const mode = options.mode === 'keep' || options.mode === 'wipe' ? options.mode : 'install';
  const seat = seatOf(options.seatUser);
  const home = seat ? `/home/${seat}` : '/home/client';
  const claim = String(options.claimToken || '');
  const ownerGiven = Number.isSafeInteger(Number(ownerId)) && Number(ownerId) > 0;
  if (mode !== 'keep' && !ownerGiven && !/^[A-Za-z0-9_-]{16,64}$/.test(claim)) {
    throw new Error('bad admin id');
  }
  const owner = mode === 'keep' || !ownerGiven ? '' : adminId(ownerId);
  const before = mode === 'wipe' ? wipeBotDataShell() : mode === 'keep' ? keepBotDataShell() : '';
  // Без ID владельца в .env бота default уходит одноразовый токен привязки MSB_ADMIN_CLAIM.
  const claimShell = mode !== 'keep' && !owner
    ? `grep -Ev '^(ADMIN_ID|OWNER_USER_ID|MSB_ADMIN_CLAIM)=' "$dest" > "$dest.tmp" || true
printf 'MSB_ADMIN_CLAIM=%s\\n' '${claim}' >> "$dest.tmp"
mv "$dest.tmp" "$dest"
chmod 600 "$dest"
`
    : '';
  const envFile = mode === 'keep' ? '' : freshBotEnvShell() + claimShell;
  const installArgs = mode === 'keep'
    ? '--source "$src" --bots default --with-ext'
    : '--source "$src" --bot-env-file "$dest" --bots default --with-ext';
  const after = mode === 'keep' ? restoreBotDataShell() : owner ? upsertAdminPython(owner, home, seat || 'client') : '';
  const placed = seat
    ? `export CLIENT_USER='${seat}'
export CLIENT_HOME='${home}'
export MSB_HOME='${home}/.msb'
`
    : '';
  const start = seat
    ? `systemctl enable --now 'msb-seat@${seat}'
if ! systemctl is-active --quiet 'msb-seat@${seat}'; then`
    : `systemctl enable msb-bot@default
${restartAllBotsShell()}if ! systemctl is-active --quiet msb-bot@default; then`;
  const args = seat ? `${installArgs} --skip-start` : installArgs;
  const body = seat
    ? before.replaceAll('/home/client', home).replaceAll('systemctl stop "msb-bot@$id"', `systemctl stop 'msb-seat@${seat}'`)
    : before;
  const kept = seat ? after.replaceAll('/home/client', home).replaceAll('client:client', `${seat}:${seat}`) : after;
  return `#!/bin/bash
set -euo pipefail
${placed}${body}
${prepareTreeShell()}
${envFile}
bash "$src/bootstrap/install.sh" ${args}
${kept}
${start}
  echo MSB_BOT_NOT_RUNNING
  exit 1
fi
echo MSB_BOT_INSTALLED
`;
}

export function buildDataWipeScript(seatUser) {
  const seat = seatOf(seatUser);
  const home = seat ? `/home/${seat}` : '/home/client';
  const body = seat
    ? wipeBotDataShell().replaceAll('/home/client', home).replaceAll('systemctl stop "msb-bot@$id"', `systemctl stop 'msb-seat@${seat}'`)
    : wipeBotDataShell();
  return `#!/bin/bash
set -euo pipefail
${body}
echo MSB_DATA_WIPED
`;
}

export function buildBotRemoveScript() {
  return `#!/bin/bash
set -euo pipefail
declare -A seen=()
ids=()
add() {
  local id="$1"
  [[ "$id" =~ ^[a-zA-Z0-9_-]{1,32}$ ]] || return 0
  [[ -n "\${seen[$id]:-}" ]] && return 0
  seen[$id]=1
  ids+=("$id")
}
shopt -s nullglob
for dir in /home/client/.msb/bots/*/; do
  add "$(basename "$dir")"
done
while read -r unit; do
  id="\${unit#msb-bot@}"
  id="\${id%.service}"
  add "$id"
done < <(systemctl list-units --all --no-legend 'msb-bot@*.service' 2>/dev/null | awk '{print $1}')
if [ "\${#ids[@]}" -eq 0 ]; then
  add default
fi
for id in "\${ids[@]}"; do
  systemctl disable --now "msb-bot@$id" 2>/dev/null || true
  systemctl reset-failed "msb-bot@$id" 2>/dev/null || true
  cwd="/home/client/.msb/bots/$id/cwd"
  if findmnt -n "$cwd" >/dev/null 2>&1; then
    umount "$cwd" || umount -l "$cwd" || true
  fi
  if [ -f /usr/local/lib/msb-fstab.py ]; then
    python3 -I -B /usr/local/lib/msb-fstab.py remove /etc/fstab /home/client/workspace "$cwd" >/dev/null || true
    if [ -f /etc/fstab.d/msb-binds.conf ]; then
      python3 -I -B /usr/local/lib/msb-fstab.py remove /etc/fstab.d/msb-binds.conf /home/client/workspace "$cwd" >/dev/null || true
    fi
  fi
  rm -rf "/home/client/.msb/bots/$id"
done
systemctl disable --now msb-bot.service 2>/dev/null || true
rm -f /root/bot-default.env
systemctl daemon-reload
active=$(systemctl list-units --all --no-legend --state=active 'msb-bot@*.service' 2>/dev/null || true)
if [ -n "$active" ] || systemctl is-active --quiet msb-bot.service; then
  echo MSB_BOT_STILL_RUNNING
  exit 1
fi
left=$(find /home/client/.msb/bots -mindepth 1 -maxdepth 1 -type d 2>/dev/null || true)
if [ -n "$left" ]; then
  echo MSB_BOT_DIR_LEFT
  exit 1
fi
echo MSB_BOT_REMOVED
`;
}

export function buildApplyBotTokenScript(seatUser) {
  const seat = seatOf(seatUser);
  const home = seat ? `/home/${seat}` : '/home/client';
  const user = seat || 'client';
  const unit = seat ? `msb-seat@${seat}` : 'msb-bot@default';
  return `#!/bin/bash
set -euo pipefail
token_file=/root/bot-default.env
if ! grep -q '^BOT_TOKEN=.\\+' "$token_file"; then
  echo BOT_TOKEN_MISSING
  exit 1
fi
envf=${home}/.msb/bots/default/.env
if [ -f "$envf" ]; then
  python3 - "$token_file" "$envf" <<'PY'
import sys
from pathlib import Path
src, dest = Path(sys.argv[1]), Path(sys.argv[2])
token = ""
for line in src.read_text().splitlines():
    if line.startswith("BOT_TOKEN=") and len(line) > len("BOT_TOKEN="):
        token = line.split("=", 1)[1]
if not token:
    raise SystemExit(2)
lines = dest.read_text().splitlines()
found = False
out = []
for line in lines:
    if line.startswith("BOT_TOKEN="):
        out.append("BOT_TOKEN=" + token)
        found = True
    else:
        out.append(line)
if not found:
    out.append("BOT_TOKEN=" + token)
dest.write_text("\\n".join(out) + "\\n")
PY
  chown ${user}:${user} "$envf"
  chmod 600 "$envf"
fi
systemctl restart ${unit}
echo MSB_BOT_TOKEN_SET
`;
}

export function buildSetAdminScript(ownerId, seatUser) {
  const owner = adminId(ownerId);
  const seat = seatOf(seatUser);
  const home = seat ? `/home/${seat}` : '/home/client';
  const user = seat || 'client';
  const unit = seat ? `msb-seat@${seat}` : 'msb-bot@default';
  return `#!/bin/bash
set -euo pipefail
install -d -m 700 -o ${user} -g ${user} ${home}/.msb
${upsertAdminPython(owner, home, user)}
systemctl restart ${unit}
echo MSB_ADMIN_ID_SET
`;
}

// Ключ доступа к модели по провайдеру записи пула. Явный env_key записи пула важнее.
export const MODEL_ENV_KEYS = Object.freeze({
  anthropic: 'ANTHROPIC_API_KEY',
  claude: 'CLAUDE_CODE_OAUTH_TOKEN',
  claude_oauth: 'CLAUDE_CODE_OAUTH_TOKEN',
  openrouter: 'OPENROUTER_API_KEY',
  proxyapi: 'PROXYAPI_KEY',
  openai: 'OPENAI_API_KEY',
});
const MODEL_KEY_DENY = new Set(['BOT_TOKEN', 'ADMIN_ID', 'OWNER_USER_ID', 'MSB_ADMIN_CLAIM', 'MSB_UPDATES_URL', 'MSB_UPDATES_TOKEN']);

export function modelEnvKey(provider, explicit) {
  const key = String(explicit || '').trim();
  if (key) return /^[A-Z][A-Z0-9_]{2,63}$/.test(key) && !MODEL_KEY_DENY.has(key) && !key.startsWith('MSB_') ? key : '';
  return MODEL_ENV_KEYS[String(provider || '').trim().toLowerCase()] || '';
}

// Пишет KEY=value в общий .env и .env бота default (0600, владелец — клиент) и перезапускает бота.
// Значение передаётся через переменную окружения python, в выводе его нет.
export function buildModelEnvScript(key, value, seatUser) {
  if (!/^[A-Z][A-Z0-9_]{2,63}$/.test(String(key || ''))) throw new Error('bad model key');
  const text = String(value || '');
  if (!text || /[\s'"\\$`]/.test(text) || text.length > 4000) throw new Error('bad model value');
  const seat = seatOf(seatUser);
  const home = seat ? `/home/${seat}` : '/home/client';
  const user = seat || 'client';
  const restart = seat
    ? `systemctl restart 'msb-seat@${seat}' || true
`
    : restartAllBotsShell();
  return `#!/bin/bash
set -euo pipefail
export MSB_MODEL_KEY='${key}'
export MSB_MODEL_VALUE='${text}'
python3 - <<'PY'
import os
from pathlib import Path
key = os.environ["MSB_MODEL_KEY"]
value = os.environ["MSB_MODEL_VALUE"]
for path in [Path("${home}/.msb/.env"), Path("${home}/.msb/bots/default/.env")]:
    if not path.parent.is_dir():
        continue
    lines = path.read_text().splitlines() if path.exists() else []
    out = [line for line in lines if not line.startswith(key + "=")]
    out.append(key + "=" + value)
    path.write_text("\\n".join(out) + "\\n")
    os.chmod(path, 0o600)
PY
unset MSB_MODEL_VALUE
for f in ${home}/.msb/.env ${home}/.msb/bots/default/.env; do
  if [ -f "$f" ]; then
    chown ${user}:${user} "$f"
    chmod 600 "$f"
  fi
done
${restart}echo MSB_MODEL_SET
`;
}
