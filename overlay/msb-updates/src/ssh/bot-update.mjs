// Лёгкое обновление бота до latest выпуска канала core из Портала.
// Портал собирает tar.gz из файлов манифеста latest (проверенных по sha256) и кладёт его на сервер.
// На сервере: бэкап кода в ~/.msb/rollback/bot-before-<ts>, замена файлов выпуска, удаление файлов
// прошлого выпуска, которых нет в новом, npm ci только при изменении package-lock.json,
// запись applied_core_version и applied_paths в ~/.msb/updates/state.json (как applyExt у бота),
// перезапуск активных msb-bot@* (или msb-seat@<seat>) и откат из бэкапа, если служба не поднялась.
// Не трогаются: .env, bots/, workspace/, updates/ (кроме state.json), local/, bot/node_modules, rollback/.
// Проверка: tests/bot-update.test.mjs.

import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const VERSION_RE = /^[\w.+\-:]{1,80}$/;
const PRESERVE = ['bots', 'workspace', '.env', 'updates', 'local', 'rollback', 'node_modules'];

export function seatName(value) {
  const user = String(value || '');
  if (!user || user === 'client') return 'client';
  if (!/^[a-z][a-z0-9]{0,31}$/.test(user) || user === 'root' || user === 'msb-admin') throw new Error('bad seat');
  return user;
}

export function safeReleasePath(rel) {
  const raw = String(rel || '').replace(/\\/g, '/');
  const parts = raw.split('/');
  if (!raw || raw.includes('\0') || raw.startsWith('/') || parts.some((p) => !p || p === '.' || p === '..')) {
    throw new Error('bad path ' + rel);
  }
  if (PRESERVE.includes(parts[0]) || parts.includes('node_modules')) throw new Error('preserve path ' + rel);
  return raw;
}

// tar.gz выпуска core: файлы манифеста из хранилища blob Портала, каждый сверяется по sha256.
export async function buildCoreBundle({ releases, dataDir }) {
  const manifest = await releases.latest('core');
  if (!manifest?.version || !VERSION_RE.test(manifest.version)) {
    throw Object.assign(new Error('no_release'), { code: 'no_release' });
  }
  const files = Array.isArray(manifest.files) ? manifest.files : [];
  if (!files.length) throw Object.assign(new Error('no_release'), { code: 'no_release' });
  const stage = await fsp.mkdtemp(path.join(os.tmpdir(), 'msb-core-'));
  try {
    const tree = path.join(stage, 'tree');
    const paths = [];
    for (const file of files) {
      const rel = safeReleasePath(file.path);
      const sha = String(file.sha256 || '');
      if (!/^[a-f0-9]{64}$/.test(sha)) throw new Error('bad sha ' + rel);
      const blob = await fsp.readFile(path.join(dataDir, 'blobs', sha.slice(0, 2), sha));
      if (crypto.createHash('sha256').update(blob).digest('hex') !== sha) throw new Error('hash mismatch ' + rel);
      const dest = path.join(tree, rel);
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      await fsp.writeFile(dest, blob, { mode: parseInt(file.mode || '644', 8) || 0o644 });
      paths.push(rel);
    }
    await fsp.writeFile(path.join(tree, '.msb-core-paths'), paths.join('\n') + '\n');
    const tarPath = path.join(stage, 'core.tar.gz');
    await execFileAsync('tar', ['-czf', tarPath, '-C', tree, '.']);
    return { version: manifest.version, paths, tarPath, cleanup: () => fsp.rm(stage, { recursive: true, force: true }) };
  } catch (err) {
    await fsp.rm(stage, { recursive: true, force: true });
    throw err;
  }
}

export function buildCoreVersionProbe({ seatUser } = {}) {
  const seat = seatName(seatUser);
  return [
    'HOME_DIR="/home/' + seat + '"',
    'CORE=$(sudo -n python3 - "$HOME_DIR/.msb" <<"PY" 2>/dev/null || true',
    'import json, sys',
    'from pathlib import Path',
    'root = Path(sys.argv[1])',
    'ver = ""',
    'try:',
    '    ver = str(json.loads((root / "updates" / "state.json").read_text()).get("applied_core_version") or "")',
    'except Exception:',
    '    pass',
    'if not ver:',
    '    try:',
    '        ver = str(json.loads((root / ".puller-state.json").read_text()).get("applied_platform_version") or "")',
    '    except Exception:',
    '        pass',
    'print(ver)',
    'PY',
    ')',
    'echo "MSB_CORE_VERSION=$CORE"',
    'if sudo -n test -d "$HOME_DIR/.msb/bot" 2>/dev/null; then echo "MSB_CORE_PRESENT=1"; else echo "MSB_CORE_PRESENT=0"; fi',
  ].join('\n');
}

export function parseCoreVersionProbe(stdout) {
  const text = String(stdout || '');
  const m = text.match(/^MSB_CORE_VERSION=(.*)$/m);
  const present = /^MSB_CORE_PRESENT=1$/m.test(text);
  const version = m ? m[1].trim() : '';
  return { version: version && VERSION_RE.test(version) ? version : null, present };
}

export function buildBotUpdateScript({ seatUser, version, bundle = '/tmp/msb-core-update.tar.gz' }) {
  const seat = seatName(seatUser);
  if (!VERSION_RE.test(String(version || ''))) throw new Error('bad version');
  if (!/^\/tmp\/[A-Za-z0-9._-]+$/.test(bundle)) throw new Error('bad bundle');
  const seatUnit = seat !== 'client';
  return SCRIPT.replaceAll('\\${', '${')
    .replaceAll('@@SEAT@@', seat)
    .replaceAll('@@VERSION@@', version)
    .replaceAll('@@BUNDLE@@', bundle)
    .replaceAll('@@SEAT_UNIT@@', seatUnit ? '1' : '0');
}

const SCRIPT = String.raw`#!/bin/bash
set -uo pipefail
SEAT='@@SEAT@@'
HOME_DIR="/home/$SEAT"
ROOT="$HOME_DIR/.msb"
VERSION='@@VERSION@@'
BUNDLE='@@BUNDLE@@'
SEAT_UNIT='@@SEAT_UNIT@@'
TOPS=(bot dialogue-mcp guard puller.cjs sync.cjs)
log() { echo "MSB_LOG=$*"; }
[ -d "$ROOT/bot" ] || { echo MSB_BOT_NOT_INSTALLED; exit 3; }
[ -f "$BUNDLE" ] || { echo MSB_BUNDLE_MISSING; exit 3; }
STAGE=$(mktemp -d /tmp/msb-core-stage.XXXXXX)
trap 'rm -rf "$STAGE" "$BUNDLE"' EXIT
tar -xzf "$BUNDLE" -C "$STAGE" || { echo MSB_BUNDLE_BAD; exit 3; }
[ -f "$STAGE/bot/index.js" ] && [ -f "$STAGE/.msb-core-paths" ] || { echo MSB_BUNDLE_BAD; exit 3; }
TS=$(date -u +%Y%m%dT%H%M%SZ)
BAK="$ROOT/rollback/bot-before-$TS"
n=0; while [ -e "$BAK" ]; do n=$((n+1)); BAK="$ROOT/rollback/bot-before-$TS-$n"; done
mkdir -p "$BAK"
for top in "\${TOPS[@]}"; do
  [ -e "$ROOT/$top" ] || continue
  if [ "$top" = bot ]; then
    mkdir -p "$BAK/bot"
    tar -C "$ROOT/bot" --exclude ./node_modules -cf - . | tar -C "$BAK/bot" -xf -
  else
    cp -a "$ROOT/$top" "$BAK/$top"
  fi
done
HAD_STATE=0; HAD_PULLER=0; HAD_LOCK=0
if [ -f "$ROOT/updates/state.json" ]; then cp -a "$ROOT/updates/state.json" "$BAK/updates-state.json"; HAD_STATE=1; fi
if [ -f "$ROOT/.puller-state.json" ]; then cp -a "$ROOT/.puller-state.json" "$BAK/puller-state.json"; HAD_PULLER=1; fi
if [ -f "$ROOT/bot/package-lock.json" ]; then HAD_LOCK=1; fi
chown -R "$SEAT:$SEAT" "$ROOT/rollback" 2>/dev/null || true
log "бэкап кода: $BAK"

OLD_PATHS="$BAK/old-paths"
python3 - "$ROOT" "$OLD_PATHS" <<'PY'
import json, sys
from pathlib import Path
root, out = Path(sys.argv[1]), Path(sys.argv[2])
try:
    paths = json.loads((root / "updates" / "state.json").read_text()).get("applied_paths") or []
except Exception:
    paths = []
out.write_text("\n".join(str(p) for p in paths) + "\n")
PY

active_units() {
  if [ "$SEAT_UNIT" = 1 ]; then
    systemctl is-active --quiet "msb-seat@$SEAT" && echo "msb-seat@$SEAT"
  else
    systemctl list-units --type=service --state=active --no-legend --plain 'msb-bot@*.service' 2>/dev/null | awk '{print $1}'
    systemctl is-active --quiet msb-bot.service && echo msb-bot.service
  fi
  return 0
}
UNITS=$(active_units | sort -u | tr '\n' ' ')
log "активные службы до обновления: \${UNITS:-нет}"

DEPS_RAN=0
restore() {
  log "откат из $BAK"
  for top in "\${TOPS[@]}"; do
    if [ "$top" = bot ]; then
      if [ -d "$BAK/bot" ]; then
        mkdir -p "$ROOT/bot"
        find "$ROOT/bot" -mindepth 1 -maxdepth 1 ! -name node_modules -exec rm -rf {} +
        cp -a "$BAK/bot/." "$ROOT/bot/"
      fi
    else
      rm -rf "\${ROOT:?}/$top"
      [ -e "$BAK/$top" ] && cp -a "$BAK/$top" "$ROOT/$top"
    fi
  done
  if [ "$HAD_STATE" = 1 ]; then cp -a "$BAK/updates-state.json" "$ROOT/updates/state.json"; else rm -f "$ROOT/updates/state.json"; fi
  if [ "$HAD_PULLER" = 1 ]; then cp -a "$BAK/puller-state.json" "$ROOT/.puller-state.json"; fi
  chown -R "$SEAT:$SEAT" "$ROOT/bot" "$ROOT/updates" 2>/dev/null || true
  if [ "$DEPS_RAN" = 1 ]; then
    log "возврат зависимостей (npm ci)"
    su -s /bin/bash -c "cd '$ROOT/bot' && npm ci --omit=dev" "$SEAT" >/dev/null 2>&1 || true
  fi
  for u in $UNITS; do systemctl restart "$u" || true; done
}

fail_with() {
  local code="$1"
  restore
  sleep 3
  local bad=""
  for u in $UNITS; do systemctl is-active --quiet "$u" || bad="$bad $u"; done
  echo "MSB_ROLLBACK=$BAK"
  [ -n "$bad" ] && echo "MSB_ROLLBACK_UNITS_DOWN=$bad"
  echo "$code"
  exit 1
}

tar -xzf "$BUNDLE" -C "$ROOT" --no-same-owner --exclude ./.msb-core-paths || fail_with MSB_EXTRACT_FAILED
python3 - "$ROOT" "$OLD_PATHS" "$STAGE/.msb-core-paths" <<'PY'
import sys
from pathlib import Path
root, old, new = Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3])
keep = set(p.strip() for p in new.read_text().splitlines() if p.strip())
bad = {"bots", "workspace", ".env", "updates", "local", "rollback", "node_modules"}
for rel in (p.strip() for p in old.read_text().splitlines() if p.strip()):
    parts = rel.split("/")
    if rel in keep or rel.startswith("/") or ".." in parts or parts[0] in bad or "node_modules" in parts:
        continue
    target = root / rel
    try:
        if target.is_file() or target.is_symlink():
            target.unlink()
    except Exception:
        pass
PY
log "файлы выпуска $VERSION разложены"

LOCK_CHANGED=0
if [ "$HAD_LOCK" = 1 ] && ! cmp -s "$BAK/bot/package-lock.json" "$ROOT/bot/package-lock.json"; then LOCK_CHANGED=1; fi
if [ ! -d "$ROOT/bot/node_modules" ]; then LOCK_CHANGED=1; fi
if [ "$LOCK_CHANGED" = 1 ]; then
  log "зависимости: npm ci (изменился package-lock.json или нет node_modules)"
  DEPS_RAN=1
  su -s /bin/bash -c "cd '$ROOT/bot' && npm ci --omit=dev" "$SEAT" >"$STAGE/npm.log" 2>&1 || { tail -n 5 "$STAGE/npm.log" | sed 's/^/MSB_LOG=npm: /'; fail_with MSB_NPM_FAILED; }
fi

python3 - "$ROOT" "$STAGE/.msb-core-paths" "$VERSION" <<'PY' || fail_with MSB_STATE_FAILED
import json, os, sys, datetime
from pathlib import Path
root, paths_file, version = Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3]
state_file = root / "updates" / "state.json"
try:
    cur = json.loads(state_file.read_text())
    if not isinstance(cur, dict):
        cur = {}
except Exception:
    cur = {}
cur["applied_core_version"] = version
cur["applied_ext_version"] = None
cur["applied_paths"] = [p.strip() for p in paths_file.read_text().splitlines() if p.strip()]
cur["updated_at"] = datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")
state_file.parent.mkdir(parents=True, exist_ok=True)
tmp = state_file.with_name("state.json.tmp")
tmp.write_text(json.dumps(cur, indent=2) + "\n")
os.chmod(tmp, 0o600)
os.replace(tmp, state_file)
PY
chown -R "$SEAT:$SEAT" "$ROOT/bot" "$ROOT/updates" 2>/dev/null || true
for top in dialogue-mcp guard puller.cjs sync.cjs; do [ -e "$ROOT/$top" ] && chown -R "$SEAT:$SEAT" "$ROOT/$top"; done

if [ -z "\${UNITS// /}" ]; then
  log "активных служб бота не было: перезапуск не нужен"
  echo "MSB_BACKUP=$BAK"
  echo "MSB_BOT_UPDATED=$VERSION"
  exit 0
fi
for u in $UNITS; do systemctl restart "$u" || log "перезапуск $u не удался"; done
for i in 1 2 3 4 5 6; do
  sleep 3
  DOWN=""
  for u in $UNITS; do systemctl is-active --quiet "$u" || DOWN="$DOWN $u"; done
  [ -z "$DOWN" ] && break
done
if [ -n "$DOWN" ]; then log "не поднялись:$DOWN"; fail_with MSB_RESTART_FAILED; fi
log "перезапущены и работают: $UNITS"
echo "MSB_BACKUP=$BAK"
echo "MSB_UNITS=$UNITS"
echo "MSB_BOT_UPDATED=$VERSION"
`;
