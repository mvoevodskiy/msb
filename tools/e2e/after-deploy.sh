#!/usr/bin/env bash
# Сквозной прогон после выкладки: настоящий клиентский путь (tools/e2e/client-journey.mjs) с созданием
# и удалением сервера, в фоне, с блокировкой от параллельных прогонов, общим таймаутом, гарантированной
# уборкой и сообщением владельцу в Telegram (тема владельца через Портал: POST /v1/admin/owner-alert).
#
#   tools/e2e/after-deploy.sh                 # в фоне, тариф max; печатает путь к логу и сразу выходит
#   tools/e2e/after-deploy.sh --foreground    # то же, но ждать конца (код выхода = итог прогона)
#   tools/e2e/after-deploy.sh --status        # идёт ли прогон сейчас и последние строки лога
#   Флаги: --tariff max|full (для full ещё --host user@ip[:port]), --timeout-min N (по умолчанию 60),
#          --deploy-host H (по умолчанию mp-mv-deploy), --no-notify.
# Коды (--foreground): 0 прошёл, 1 не прошёл, 2 не стартовал, 3 уже идёт другой прогон.
# Скрипт ничего не коммитит: итог дописывается в tools/e2e/history.jsonl, коммит — вместе со следующим шагом работы.
# Подробно: tools/e2e/README.md, раздел «После выкладки».
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
STATE="${MSB_E2E_STATE:-$HOME/.local/state/msb-e2e}"
LOCK="$STATE/after-deploy.lock"
TARIFF=max; FOREGROUND=0; TIMEOUT_MIN=60; DEPLOY_HOST=mp-mv-deploy; NOTIFY=1; HOST_ARG=(); STATUS=0
ORIG_ARGS=("$@")

while [[ $# -gt 0 ]]; do
  case "$1" in
    --tariff) TARIFF="$2"; shift 2 ;;
    --host) HOST_ARG=(--host "$2"); shift 2 ;;
    --timeout-min) TIMEOUT_MIN="$2"; shift 2 ;;
    --deploy-host) DEPLOY_HOST="$2"; shift 2 ;;
    --no-notify) NOTIFY=0; shift ;;
    --foreground) FOREGROUND=1; shift ;;
    --status) STATUS=1; shift ;;
    -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
    *) echo "неизвестный флаг: $1" >&2; exit 2 ;;
  esac
done
[[ "$TARIFF" == max || "$TARIFF" == full ]] || { echo "--tariff max|full" >&2; exit 2; }
[[ "$TIMEOUT_MIN" =~ ^[0-9]+$ && "$TIMEOUT_MIN" -ge 15 ]] || { echo "--timeout-min: целое число минут, не меньше 15" >&2; exit 2; }
mkdir -p "$STATE"

if [[ $STATUS == 1 ]]; then
  if ! flock -n "$LOCK" true 2>/dev/null; then echo "прогон идёт"; else echo "прогона нет"; fi
  last="$(ls -1t "$STATE"/after-deploy-*.log 2>/dev/null | head -1)"
  [[ -n "$last" ]] && { echo "лог: $last"; tail -n 15 "$last"; }
  exit 0
fi

if [[ $FOREGROUND == 0 ]]; then
  if ! flock -n "$LOCK" true 2>/dev/null; then echo "уже идёт другой прогон (tools/e2e/after-deploy.sh --status)" >&2; exit 3; fi
  log="$STATE/after-deploy-$(date +%Y%m%d-%H%M%S).log"
  setsid nohup "$0" "${ORIG_ARGS[@]}" --foreground >"$log" 2>&1 < /dev/null &
  echo "e2e после выкладки запущен в фоне (pid $!), лог: $log"
  echo "итог придёт в Telegram и допишется в tools/e2e/history.jsonl"
  exit 0
fi

exec 9>"$LOCK"
if ! flock -n 9; then echo "уже идёт другой прогон" >&2; exit 3; fi

say() { printf '[%s] %s\n' "$(date '+%H:%M:%S')" "$*"; }
notify() {
  [[ $NOTIFY == 1 ]] || { say "уведомление выключено (--no-notify)"; return 0; }
  local key="$1" text="$2" body out
  body="$(KEY="$key" TEXT="$text" node -e 'process.stdout.write(Buffer.from(JSON.stringify({key:process.env.KEY,text:process.env.TEXT})).toString("base64"))')"
  # Сервисный токен Портала читается на сервере и наружу не выходит; бот и тема владельца — настройки Портала.
  out="$(ssh -o BatchMode=yes -o ConnectTimeout=20 "$DEPLOY_HOST" bash -s <<EOF 2>&1
set -eu
T=\$(grep '^PORTAL_SERVICE_TOKEN=' ~/msb-updates/env | cut -d= -f2-)
printf %s '$body' | base64 -d | curl -s -m 30 -w ' %{http_code}' -X POST -H "Authorization: Bearer \$T" -H 'content-type: application/json' --data-binary @- http://127.0.0.1:8788/v1/admin/owner-alert
EOF
)"
  say "уведомление владельцу (тема владельца через Портал): $out"
  [[ "$out" == *'"sent"'*' 200' ]] && return 0
  # Запасной путь (тема владельца не настроена или не ответила): тот же, что шаг «Приветствие Михаилу» —
  # бот TG_TEST_BOT из .env репозитория пишет на первый INSTALLER_ADMIN_TG_IDS Портала. Токен не печатается.
  say "запасной путь: бот TG_TEST_BOT → INSTALLER_ADMIN_TG_IDS"
  TEXT="$text" HERE="$HERE" REPO="$REPO" DEPLOY_HOST="$DEPLOY_HOST" node --input-type=module -e '
    import path from "node:path";
    const e = process.env;
    const { readEnvFile, createRemote, redactor } = await import(path.join(e.HERE, "client-journey.mjs"));
    const env = readEnvFile(path.join(e.REPO, ".env"));
    const redact = redactor([env.TG_TEST_BOT, env.NETANGELS_API_KEY]);
    try {
      if (!env.TG_TEST_BOT) throw new Error("нет TG_TEST_BOT в .env");
      const chat = createRemote(e.DEPLOY_HOST, redact).adminTgId();
      // Отправка с сервера деплоя: токен и тело уходят туда через stdin ssh и наружу не печатаются.
      const { execFileSync } = await import("node:child_process");
      const body = Buffer.from(JSON.stringify({ chat_id: chat, text: e.TEXT })).toString("base64");
      const out = execFileSync("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=20", e.DEPLOY_HOST, "bash -s"], {
        input: "set -eu\nK='" + env.TG_TEST_BOT.replace(/'/g, "") + "'\nprintf %s '" + body + "' | base64 -d | curl -s -m 30 -X POST -H 'content-type: application/json' --data-binary @- \"https://api.telegram.org/bot$K/sendMessage\"\n",
        encoding: "utf8", timeout: 60000 });
      let r = {};
      try { r = JSON.parse(out || "{}"); } catch { r = {}; }
      if (!r.ok) throw new Error("sendMessage: " + (r.description || "ошибка"));
      console.log("запасной путь: доставлено");
    } catch (err) { console.log("запасной путь: НЕ доставлено — " + redact(err.message).slice(0, 200)); process.exit(1); }
  ' 2>&1 | while IFS= read -r line; do say "$line"; done
  return "${PIPESTATUS[0]}"
}

HISTORY="$HERE/history.jsonl"
RUN_ID="$(date -u +%Y%m%dt%H%M)-$(od -An -N2 -tx1 /dev/urandom | tr -d ' \n')"
JOURNEY_LOG="$STATE/journey-$RUN_ID.log"
say "e2e $RUN_ID: тариф $TARIFF, таймаут $TIMEOUT_MIN мин, лог пути $JOURNEY_LOG"

cd "$REPO"
timeout --kill-after=120 "${TIMEOUT_MIN}m" node "$HERE/client-journey.mjs" --tariff "$TARIFF" "${HOST_ARG[@]}" \
  --deploy-host "$DEPLOY_HOST" --run-id "$RUN_ID" --no-commit --timeout-min "$((TIMEOUT_MIN - 10))" >"$JOURNEY_LOG" 2>&1
rc=$?
tail -n 40 "$JOURNEY_LOG"
say "путь завершился, код $rc"

# Итоговая запись этого прогона (если путь успел её дописать).
summary() {
  RUN_ID="$1" HISTORY="$HISTORY" node -e '
    const fs = require("fs");
    const rows = fs.readFileSync(process.env.HISTORY, "utf8").trim().split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const r = rows.reverse().find((x) => x.run === process.env.RUN_ID);
    if (!r) { console.log(["none", "-", "-", "-", "-", "-", "-"].join("\t")); process.exit(0); }
    const cleanOk = (r.cleanup || []).every((x) => x.ok) && !(r.vm && r.vm.deleted === false);
    const failed = r.failed_step ? (r.steps || []).find((x) => x.name === r.failed_step) : null;
    const one = (s) => String(s || "-").replace(/[\t\n]+/g, " ").slice(0, 300) || "-";
    console.log([r.ok ? "ok" : "fail", cleanOk ? "clean" : "dirty", r.installation || "-", r.minutes,
      (r.warnings || []).map((w) => w.code).join(",") || "-", one(r.failed_step), failed ? one(failed.detail) : "-"].join("\t"));
  '
}
IFS=$'\t' read -r R_OK R_CLEAN R_INST R_MIN R_WARN R_STEP R_DETAIL < <(summary "$RUN_ID")
[[ "$R_INST" == "-" || -z "$R_INST" ]] && R_INST="$(grep -oE 'site_[0-9a-f]{16}' "$JOURNEY_LOG" | head -1 || true)"

# Гарантированная уборка: путь убит таймаутом, не дописал итог или сам не убрал за собой.
CLEANUP_NOTE=""
if [[ ( "$R_OK" == none || "$R_CLEAN" == dirty ) && -z "$R_INST" ]]; then
  CLEANUP_NOTE="установка не успела создаться или неизвестна — проверь пул и VM вручную (лог $JOURNEY_LOG)"
  say "$CLEANUP_NOTE"
elif [[ "$R_OK" == none || "$R_CLEAN" == dirty ]]; then
  say "уборка отдельным проходом (установка ${R_INST:-неизвестна})"
  if timeout --kill-after=60 15m node "$HERE/client-journey.mjs" --no-commit --deploy-host "$DEPLOY_HOST" \
      --run-id "$RUN_ID" --cleanup-only "$R_INST" >>"$JOURNEY_LOG" 2>&1; then
    CLEANUP_NOTE="уборка вторым проходом: прошла"
  else
    CLEANUP_NOTE="уборка вторым проходом: НЕ прошла — проверь VM и данные вручную (лог $JOURNEY_LOG)"
  fi
  say "$CLEANUP_NOTE"
fi
if [[ "$R_OK" == none ]]; then
  # Путь не успел записать итог (таймаут/падение) — дописываем короткую запись сами.
  RUN_ID="$RUN_ID" TARIFF="$TARIFF" INST="$R_INST" RC="$rc" NOTE="$CLEANUP_NOTE" HISTORY="$HISTORY" node -e '
    const e = process.env;
    const rec = { run: e.RUN_ID, at: new Date().toISOString(), tariff: e.TARIFF, ok: false, minutes: null, installation: e.INST || null,
      vm: null, failed_step: e.RC === "124" || e.RC === "137" ? "общий таймаут after-deploy" : "путь упал, код " + e.RC,
      warnings: [], steps: [], cleanup: [{ name: "after-deploy", ok: !/НЕ прошла|вручную/.test(e.NOTE), detail: e.NOTE || "нечего" }], source: "after-deploy" };
    require("fs").appendFileSync(e.HISTORY, JSON.stringify(rec) + "\n");'
  if [[ $rc == 124 || $rc == 137 ]]; then R_STEP="общий таймаут $TIMEOUT_MIN мин"; else R_STEP="путь упал, код $rc"; fi
  R_DETAIL="$(grep -E '^Ошибка|✖' "$JOURNEY_LOG" | tail -1 | cut -c1-300)"
fi

host="$(hostname -s)"
if [[ "$R_OK" == ok && -z "$CLEANUP_NOTE" ]]; then
  text="✅ e2e после выкладки прошёл: тариф $TARIFF, $R_MIN мин, сервер создан и удалён"
  [[ "$R_WARN" != "-" ]] && text+=". Предупреждения: $R_WARN"
  final=0
else
  text="❌ e2e после выкладки НЕ прошёл ($RUN_ID, тариф $TARIFF)"
  [[ "$R_STEP" != "-" && -n "$R_STEP" ]] && text+=$'\n'"Шаг: $R_STEP"
  [[ "$R_DETAIL" != "-" && -n "$R_DETAIL" ]] && text+=$'\n'"Причина: $R_DETAIL"
  [[ "$R_WARN" != "-" && -n "$R_WARN" ]] && text+=$'\n'"Предупреждения: $R_WARN"
  [[ -n "$CLEANUP_NOTE" ]] && text+=$'\n'"$CLEANUP_NOTE"
  text+=$'\n'"Лог: $host:$JOURNEY_LOG"
  final=1
fi
notify "e2e:$RUN_ID" "$text" || say "ВНИМАНИЕ: сообщение владельцу не доставлено"
say "итог: $([[ $final == 0 ]] && echo прошёл || echo НЕ прошёл); запись в tools/e2e/history.jsonl"
exit $final
