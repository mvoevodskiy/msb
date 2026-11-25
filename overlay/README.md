# Что осталось в overlay

[← Проект](../README.md) · [Провайдеры ядра](../.msb/bot/src/providers/README.md)

CLI-провайдеры больше не отдельный слой. Их код — [`.msb/bot/src/providers`](../.msb/bot/src/providers/README.md),
вход процесса — [`.msb/bot/index.js`](../.msb/bot/index.js).

[msb-updates](msb-updates/README.md) — отдельный сервис публикации и установки, не обвязка бота.

`install.sh` оставлен, чтобы старые команды завершались без смены `ExecStart`.
