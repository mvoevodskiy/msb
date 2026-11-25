#!/usr/bin/env bash
# Совместимый вход. CLI-провайдеры входят в ядро (.msb/bot/src/providers) и ставятся bootstrap/install.sh.
# Отдельный слой, PATH-shim и drop-in 60-ext-entry.conf больше не накладываются.
echo "[overlay] провайдеры уже в ядре; отдельная установка не нужна" >&2
exit 0
