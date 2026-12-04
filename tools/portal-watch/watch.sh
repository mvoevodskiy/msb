#!/usr/bin/bash
# Следит за cursor-agent координатора. Сам продукт не пишет.
# Зависание — нет новых строк журнала. Зацикливание — один и тот же сбой подряд.
set -u
ROOT="/home/mvoevodskiy/Projects/msb"
WATCH="$ROOT/tools/portal-watch"
LOG="$WATCH/agent.log"
PIDFILE="$WATCH/agent.pid"
STATUS="$WATCH/status.txt"
HEART="$WATCH/heartbeat.log"
LOCK="$WATCH/watch.lock"
INTERVAL="${PORTAL_WATCH_INTERVAL:-180}"
STALL="${PORTAL_WATCH_STALL:-900}"
MAX_RESTARTS="${PORTAL_WATCH_MAX_RESTARTS:-6}"
RESTARTS="$WATCH/restarts.count"

mkdir -p "$WATCH"
touch "$LOG" "$HEART"
echo 0 > "$RESTARTS"

log_size() {
  wc -c < "$LOG" | tr -d ' '
}

agent_alive() {
  local pid
  pid="$(cat "$PIDFILE" 2>/dev/null || true)"
  [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null
}

same_failure_loop() {
  local tail
  tail="$(tail -n 40 "$LOG" 2>/dev/null || true)"
  [[ -z "$tail" ]] && return 1
  # Один и тот же явный сбой, повторённый много раз подряд.
  local last count
  last="$(printf '%s\n' "$tail" | grep -E 'Error|ELOOP|BLOCKED|fatal' | tail -n 1 || true)"
  [[ -z "$last" ]] && return 1
  count="$(printf '%s\n' "$tail" | grep -F "$last" | wc -l | tr -d ' ')"
  [[ "$count" -ge 5 ]]
}

worktree_dir() {
  local found
  found="$(find "$HOME/.cursor/worktrees" -maxdepth 3 -type d -name 'portal-8h' 2>/dev/null | head -n 1)"
  if [[ -n "$found" ]]; then
    printf '%s' "$found"
  else
    printf '%s' "$ROOT"
  fi
}

start_agent() {
  local mode="$1"
  local pid ws
  if agent_alive; then
    echo "alive $(cat "$PIDFILE")" > "$STATUS"
    return 0
  fi
  local n
  n="$(cat "$RESTARTS" 2>/dev/null || echo 0)"
  if [[ "$mode" == resume && "$n" -ge "$MAX_RESTARTS" ]]; then
    echo "STOPPED restarts=$n" > "$STATUS"
    return 1
  fi
  ws="$(worktree_dir)"
  cd "$ws" || exit 1
  if [[ "$mode" == resume ]]; then
    stdbuf -oL -eL agent -p --force --trust --yolo --sandbox disabled \
      --workspace "$ws" \
      "Продолжай каталог portal в этом worktree. Дочитай $WATCH/COORDINATOR.md и heartbeat.log. Не начинай второй продукт. Доведи до READY_FOR_REVIEW." \
      >> "$LOG" 2>&1 &
  else
    stdbuf -oL -eL agent -p --force --trust --yolo --sandbox disabled \
      --worktree portal-8h \
      --workspace "$ROOT" \
      "$(cat "$WATCH/COORDINATOR.md")" \
      >> "$LOG" 2>&1 &
  fi
  pid=$!
  echo "$pid" > "$PIDFILE"
  if [[ "$mode" == resume ]]; then
    echo $((n + 1)) > "$RESTARTS"
  fi
  echo "started pid=$pid mode=$mode ws=$ws $(date -Is)" > "$STATUS"
}

exec 9>"$LOCK"
if ! flock -n 9; then
  echo "watch already running" > "$STATUS"
  exit 0
fi

start_agent fresh
prev="$(log_size)"
prev_at="$(date +%s)"

while true; do
  sleep "$INTERVAL"
  now="$(date +%s)"
  size="$(log_size)"
  if grep -q 'Authentication required' "$LOG" 2>/dev/null; then
    if agent_alive; then
      kill "$(cat "$PIDFILE")" 2>/dev/null || true
    fi
    echo "AUTH $(date -Is) cursor agent login required" > "$STATUS"
    exit 4
  fi
  if grep -q 'READY_FOR_REVIEW' "$HEART" 2>/dev/null; then
    echo "READY_FOR_REVIEW $(date -Is)" > "$STATUS"
    exit 0
  fi
  if same_failure_loop; then
    if agent_alive; then
      kill "$(cat "$PIDFILE")" 2>/dev/null || true
    fi
    echo "LOOP $(date -Is)" > "$STATUS"
    exit 2
  fi
  if agent_alive; then
    if [[ "$size" != "$prev" ]]; then
      prev="$size"
      prev_at="$now"
      echo "running pid=$(cat "$PIDFILE") bytes=$size $(date -Is)" > "$STATUS"
    elif [[ $((now - prev_at)) -ge "$STALL" ]]; then
      echo "STALL pid=$(cat "$PIDFILE") silent=$((now - prev_at))s $(date -Is)" > "$STATUS"
      kill "$(cat "$PIDFILE")" 2>/dev/null || true
      sleep 2
      start_agent resume || exit 3
      prev="$(log_size)"
      prev_at="$(date +%s)"
    fi
  else
    echo "exited $(date -Is)" > "$STATUS"
    if grep -q 'READY_FOR_REVIEW' "$HEART" 2>/dev/null; then
      echo "READY_FOR_REVIEW $(date -Is)" > "$STATUS"
      exit 0
    fi
    start_agent resume || exit 3
    prev="$(log_size)"
    prev_at="$(date +%s)"
  fi
done
