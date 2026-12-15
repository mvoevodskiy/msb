#!/usr/bin/env bash
set -euo pipefail
HOST="${1:?usage: deploy-to-host.sh <ssh-host>}"
REMOTE_ROOT="${REMOTE_ROOT:-$HOME/msb-updates}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

SSH=(ssh -o BatchMode=yes)
if [[ -n "${SSH_PROXY_JUMP:-}" ]]; then
  SSH+=(-J "$SSH_PROXY_JUMP")
fi

"${SSH[@]}" "$HOST" "mkdir -p '$REMOTE_ROOT'/{app,data,deploy,pgdata}"

REPO="$(cd "$ROOT/../.." && pwd)"
snap="$(mktemp)"
tar -C "$REPO" -czf "$snap" \
  --exclude node_modules \
  --exclude '.git' \
  --exclude '.msb/bot/versions' \
  --exclude '.msb/bots' \
  --exclude '.env' \
  --exclude 'overlay/msb-updates' \
  --exclude 'overlay/crm-portal' \
  bootstrap .msb systemd usr-local-bin usr-local-sbin usr-local-lib etc overlay
"${SSH[@]}" "$HOST" "cat > '$REMOTE_ROOT/data/bootstrap-snapshot.tar.gz'" < "$snap"
rm -f "$snap"

# Ничего не удаляем: прежние app и crm-portal переносятся в резервную копию на сервере.
DEPLOY_TS="$(date +%Y%m%d-%H%M%S)"
BK="$REMOTE_ROOT/../backups/pre-$DEPLOY_TS-deploy"
"${SSH[@]}" "$HOST" "mkdir -p '$BK' && cp -a '$REMOTE_ROOT/env' '$BK/env' 2>/dev/null; true"
tar -C "$ROOT" --exclude=node_modules --exclude=data-runtime --exclude=.git -czf - . \
  | "${SSH[@]}" "$HOST" "{ [ ! -e '$REMOTE_ROOT/app' ] || mv '$REMOTE_ROOT/app' '$BK/app-prev'; } && mkdir -p '$REMOTE_ROOT/app' && tar -C '$REMOTE_ROOT/app' -xzf -"

if [[ -d /tmp/msb-updates-data ]]; then
  tar -C /tmp/msb-updates-data -czf - . \
    | "${SSH[@]}" "$HOST" "mkdir -p '$REMOTE_ROOT/data' && tar -C '$REMOTE_ROOT/data' -xzf -"
fi

tar -C "$REPO/overlay/crm-portal" --exclude tests -czf - . \
  | "${SSH[@]}" "$HOST" "{ [ ! -e '$REMOTE_ROOT/crm-portal' ] || mv '$REMOTE_ROOT/crm-portal' '$BK/crm-portal-moved'; } && mkdir -p '$REMOTE_ROOT/crm-portal' && tar -C '$REMOTE_ROOT/crm-portal' -xzf -"

"${SSH[@]}" "$HOST" \
  "REMOTE_ROOT=$(printf %q "$REMOTE_ROOT") PUBLIC_BASE_URL=$(printf %q "${PUBLIC_BASE_URL:-}") PORT_OVERRIDE=$(printf %q "${PORT:-}") bash -s" <<'EOF'
set -euo pipefail
cd "$REMOTE_ROOT/app"
if [[ ! -f "$REMOTE_ROOT/env" ]]; then
  cp deploy/env.example "$REMOTE_ROOT/env"
  {
    echo "MSB_UPDATES_DATA=/data"
    echo "HUB_EGRESS_IPS=127.0.0.1"
    echo "BOT_MODE=webhook"
  } >> "$REMOTE_ROOT/env"
fi
python3 - "$REMOTE_ROOT/env" "$PUBLIC_BASE_URL" "$PORT_OVERRIDE" <<'PY'
import sys
from pathlib import Path
path, base, port = Path(sys.argv[1]), sys.argv[2].strip().rstrip("/"), sys.argv[3].strip()
lines = path.read_text().splitlines() if path.exists() else []
updates = {}
if base:
    updates["PUBLIC_BASE_URL"] = base
if port:
    updates["PORT"] = port
found = set()
out = []
for line in lines:
    key = line.split("=", 1)[0]
    if key in updates:
        out.append(key + "=" + updates[key])
        found.add(key)
    else:
        out.append(line)
for key, value in updates.items():
    if key not in found:
        out.append(key + "=" + value)
path.write_text("\n".join(out) + "\n")
path.chmod(0o600)
PY
pick_compose() {
  if docker-compose version >/dev/null 2>&1; then COMPOSE=(docker-compose); return 0; fi
  if docker compose version >/dev/null 2>&1; then COMPOSE=(docker compose); return 0; fi
  if sudo -n docker-compose version >/dev/null 2>&1; then COMPOSE=(sudo -n docker-compose); return 0; fi
  if sudo -n docker compose version >/dev/null 2>&1; then COMPOSE=(sudo -n docker compose); return 0; fi
  return 1
}
if ! pick_compose; then
  echo 'docker compose is not available' >&2
  exit 1
fi
export HOST_UID="$(id -u)" HOST_GID="$(id -g)"
export ENV_FILE="$REMOTE_ROOT/env"
export DATA_DIR="$REMOTE_ROOT/data"
export PGDATA_DIR="$REMOTE_ROOT/pgdata"
mkdir -p "$PGDATA_DIR"
if [[ -f "$REMOTE_ROOT/crm-portal/register.mjs" ]]; then
  printf 'CRM_EXTENSIONS=%s\n' "$REMOTE_ROOT/crm-portal/register.mjs" > "$REMOTE_ROOT/crm-extension.env"
  chmod 600 "$REMOTE_ROOT/crm-extension.env"
fi
PORT="$(awk -F= '$1=="PORT"{print $2}' "$REMOTE_ROOT/env" | tail -1)"
export PORT="${PORT:-8788}"
docker tag msb-updates:local "msb-updates:pre-$(date +%Y%m%d-%H%M)" 2>/dev/null || true
"${COMPOSE[@]}" -p msb-updates -f deploy/compose.yaml build msb-updates
# База (msb-portal-db) не пересоздаётся никогда: поднимаем её, только если её нет, а приложение — с --no-deps.
if ! docker inspect msb-portal-db >/dev/null 2>&1; then
  "${COMPOSE[@]}" -p msb-updates -f deploy/compose.yaml up -d portal-db
fi
docker rm -f msb-updates >/dev/null 2>&1 || true
systemctl --user disable --now msb-updates.service || true
rm -f "$HOME/.config/systemd/user/msb-updates.service"
systemctl --user daemon-reload || true
"${COMPOSE[@]}" -p msb-updates -f deploy/compose.yaml up -d --no-deps --force-recreate msb-updates
sleep 2
"${COMPOSE[@]}" -p msb-updates -f deploy/compose.yaml ps
curl -fsS "http://127.0.0.1:${PORT}/healthz" || true
echo
EOF

# Сквозной прогон после выкладки (tools/e2e/README.md). Отключить: MSB_E2E_AFTER_DEPLOY=0.
if [[ "${MSB_E2E_AFTER_DEPLOY:-1}" != 0 && -x "$REPO/tools/e2e/after-deploy.sh" ]]; then
  "$REPO/tools/e2e/after-deploy.sh" --deploy-host "$HOST" || echo "e2e после выкладки не запустился" >&2
fi
