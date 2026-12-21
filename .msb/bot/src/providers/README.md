# CLI-провайдеры

[Что сохраняется при смене провайдера](independence.md)

[← Вход ядра](../../src/main.mjs) ·
[Проект](../../../../README.md) ·
[Telegram ←](../../src/telegram/README.md) ·
[Исполнение агента ←](../../src/agent/README.md)

Codex, Cursor, Grok Build, Qwen, выбор провайдера, native auth, модели и локальный
constructor API входят в ядро. [index.js](../../index.js) вызывает [`prepare`](integration/startup.mjs)
до [main](../../src/main.mjs). [createBot](../../src/telegram/bot.mjs) ставит обработчик входа.
Ход запускает [`shim/run-turn.mjs`](shim/run-turn.mjs) напрямую, без PATH-подмены `claude`.
[`install.mjs`](install.mjs) сохраняет `prepare` и `installUpdateHook`.

Локальные пакеты владельца сервера (устойчивы к релизу/`applyExt`): каталог
`<root>/local/ext/`, загрузчик [`local-ext.mjs`](local-ext.mjs),
документация — [local-ext/README.md](local-ext/README.md).

## Выбор и авторизация

| Задача | Модуль → функция / маршрут | Проверка |
|---|---|---|
| Сжать текущую беседу Codex | [`compact-codex.mjs`](compact-codex.mjs): resume → compact → подтверждённый `contextCompaction` | [compact-codex](tests/compact-codex.test.mjs), [core routing](../../../../.msb/bot/tests/compact-routing.test.mjs) |
| Прочитать доступные навыки Codex | [`codex-skills.mjs`](codex-skills.mjs): captured cwd/provider → native metadata → core catalog; [`codex-skills-rpc.mjs`](codex-skills-rpc.mjs) отвечает за stdio/close | [core ingress](../../../../.msb/bot/tests/skills-native.test.mjs), [mapping](tests/codex-skills.test.mjs), [transport](tests/codex-skills-rpc.test.mjs) |
| Подготовить авторизацию Codex для хода и `/compact` | [`codex-auth-env.mjs`](codex-auth-env.mjs): `codexChildEnvironment`, native login → per-bot/shared env | [codex-auth-env](tests/codex-auth-env.test.mjs) |
| Найти доступные CLI-провайдеры | [`providers.mjs`](providers.mjs): `PROVIDERS`, `getProvider` | [menu](tests/menu.test.mjs), [store](tests/store.test.mjs) |
| Подключить OpenAI-compatible (ключ + URL + модель) | [`openai-compat.mjs`](openai-compat.mjs), wizard в [`text-input`](integration/text-input.mjs); ход — [`adapters/openai.mjs`](adapters/openai.mjs) | [openai-compat](tests/openai-compat.test.mjs) |
| Показать Codex в «Движках» | [`engine-menu.mjs`](engine-menu.mjs): `buildEngineProviderView`, `registerEngineProviderView`; core `enginesScreen` | [core engine-menu](../../../../.msb/bot/tests/engine-menu.test.mjs), [core + overlay](tests/reference/engine-menu.test.mjs) |
| Переключить провайдера из кнопки | [`integration/callbacks.mjs`](integration/callbacks.mjs): `handleCallback`, `ext:conn:set:<id>` | [provider-switch](tests/reference/provider-switch.test.mjs), [engine-menu](tests/reference/engine-menu.test.mjs) |
| Проверить вход Codex / начать device login | [`auth-wire.mjs`](auth-wire.mjs): `codexLoginStatus`, `startCodexDeviceLogin`; [`integration/native-login.mjs`](integration/native-login.mjs): `connectCodexNative` | [auth-wire](tests/auth-wire.test.mjs), [device login](tests/codex-device-login.test.mjs), [engine-menu](tests/reference/engine-menu.test.mjs) |
| Native вход Cursor / Grok Build | [`cursor-auth.mjs`](cursor-auth.mjs), [`grok-auth.mjs`](grok-auth.mjs); [`native-login`](integration/native-login.mjs): `connectCursorNative`, `connectGrokNative` | [native-auth-login](tests/native-auth-login.test.mjs), [setup-bypass](tests/setup-bypass.test.mjs) |
| Убедиться, что CLI установлен | [`ensure-cli.mjs`](ensure-cli.mjs): `ensureProviderCli` | [ensure-cli](tests/ensure-cli.test.mjs) |
| Сохранить ключ Qwen (и запасные API-ключи) | [`env.mjs`](env.mjs): `saveProviderSecret`; [`auth-wire.mjs`](auth-wire.mjs): `wireProviderAuth`; [`integration/text-input.mjs`](integration/text-input.mjs): `handleAuthMessage` | [env](tests/env.test.mjs), [auth-wire](tests/auth-wire.test.mjs) |

Выбор Codex: готовность CLI → проверка нативного входа → обновление
[состояния](setup-bypass.mjs) → подготовка транспорта стандартного профиля.
Относительный CODEX_HOME разрешается от выбранного проекта. Та же папка используется
для проверки статуса и подтверждения device login через `ext:auth:codex`.
Перед выбором профиль сверяется с текущим проектом внутри записи состояния.
При отказе остаются предыдущий движок и его сессия. Открытие «Движков» только
читает store. Вход хранится в native auth, секрет не запрашивается в Telegram.

Owner-check выполняется в [`installUpdateHook`](integration/update-hook.mjs) до действий overlay;
необработанное событие передаётся ядру. При разделении сохранять эту границу,
порядок callback-ветвей и штатный Claude token flow.

## Модель и сессия

| Данные / действие | Реализация | Проверка |
|---|---|---|
| Active provider, native sessions, models, efforts | [`store.mjs`](store.mjs): `loadStore`, `setActive`, `setSession`, `setSelectedModel`, `setSelectedEffort`; [`store-lock.mjs`](store-lock.mjs) сериализует записи между процессами | [store](tests/store.test.mjs), [конкурентные записи](tests/store-concurrency.test.mjs), [provider-switch](tests/reference/provider-switch.test.mjs) |
| Каталог и отображаемая модель | [`models-catalog.mjs`](models-catalog.mjs): `listModelsForProvider`, `resolveDisplayedModel`; [`menu.mjs`](menu.mjs): `buildModelMenu`, `buildAgentMenu` | [menu](tests/menu.test.mjs), [codex-native](tests/codex-native.test.mjs) |
| Применить модель/effort в store и native config | [`apply-model.mjs`](apply-model.mjs): `applyProviderModel`, `applyProviderEffort` | [apply-model](tests/apply-model.test.mjs) |
| Сохранить UI-режим прав | [`integration/actions.mjs`](integration/actions.mjs): `writeBotPermissionMode`; совместимый реэкспорт из [`menu.mjs`](menu.mjs) | [menu-handlers](../../../../.msb/bot/tests/menu-handlers.test.mjs) проверяет сохранение native Codex session |
| Согласовать provider с auth gate ядра | [`setup-bypass.mjs`](setup-bypass.mjs): `syncExtAuthGate`; [`state-update.mjs`](state-update.mjs): `updateBotState` | [setup-bypass](tests/setup-bypass.test.mjs), [engine-menu](tests/reference/engine-menu.test.mjs) |
| Сохранить отдельные беседы при смене CLI | [`provider-sessions.mjs`](provider-sessions.mjs): `switchProviderSession` в общей транзакции state | [provider-sessions](tests/provider-sessions.test.mjs), [turn-lifecycle](../../../../.msb/bot/tests/turn-lifecycle.test.mjs) |
| Снять прежнюю паузу Codex при успешном выборе Claude | [`codex-pause-switch.mjs`](codex-pause-switch.mjs) → [marker](../../../../.msb/bot/src/engines/sleep-marker.mjs), прежние callback/сессии | [codex-pause-switch](../../../../.msb/bot/tests/codex-pause-switch.test.mjs), [sleep-marker](../../../../.msb/bot/tests/sleep-marker.test.mjs) |

Основной provider store — `<root>/bots/<id>/ext-providers.json`;
`<root>` выбирает [shared profile](../../../../.msb/bot/shared/README.md). Core-профиль
`state.json` и native Codex config имеют отдельные роли. Активная беседа остаётся
в `ccSessionId`; при выборе другого CLI её ID временно хранится в
`parkedCcSessions` того же state, а ID выбранного CLI возвращается в `ccSessionId`.
`ext-providers.json` хранит последние наблюдавшиеся native ID как метаданные и не
используется для автоматического возобновления после `/newtask` или `/clear`.
При явном выборе Claude из приостановленного Codex внутренний `codexPauseSwitch`
в `state.json` хранит ID, ревизию метки и эпоху сессии до завершения операции.
Повтор после сбоя не удаляет более новую метку; обычный выбор без паузы не создаёт
эту запись. Снятие метки не запускает отложенное знакомство другого provider.
Записи store синхронизируются через SQLite lock-файл рядом с JSON (0600, без
секретов); блокировка освобождается ОС при завершении процесса. Чтение JSON
по-прежнему не меняет state. Смена провайдера увеличивает `sessionEpoch`, чтобы поздний ответ старого хода не
заменил текущую сессию. Повторный выбор того же provider не переключает беседу.

Выбор Codex из store имеет приоритет над значением из native config. Если
CODEX_HOME относительный, [разрешение профиля](../../shared/codex-profile.mjs)
использует каталог активного проекта. Модель, глубина и кэш в меню относятся к
этому профилю. Явный выбор записывает значение в store и config.toml этого
профиля. [Запись настроек](codex-config-write.mjs) берёт общий lock нативного
файла, затем lock store бота. Публикация store завершает операцию, а при её
отказе восстанавливается прежний config.toml. Transport использует тот же
нативный lock. Обычный ход читает внешний профиль без записи HTTP-настроек
в него или в неактивный HOME/.codex. [Профиль](tests/codex-profile-preferences.test.mjs),
[проверки сохранения](tests/apply-model.test.mjs).

## Исполнение CLI

[`shim/run-turn.mjs`](shim/run-turn.mjs) — граница с ядром: читает Claude argv/stdin,
выбирает provider и возвращает совместимые stream-json события. Для хода нового
ядра provider фиксируется вместе с `ccSessionId` при чтении state и передаётся в
shim; поздняя смена меню не направляет начатый запрос другому CLI. Прямые legacy
вызовы без снимка продолжают читать активный provider из store.

| Подмодуль | Файл → функция | Проверка |
|---|---|---|
| Claude passthrough / alternate dispatch | [`shim/run-turn.mjs`](shim/run-turn.mjs): `runAlternate` и ветка Claude | [provider-switch](tests/reference/provider-switch.test.mjs) |
| Codex exec, resume, stream parsing | [`adapters/codex.mjs`](adapters/codex.mjs): `runCodexTurn`, `buildCodexExecArgs`, `parseCodexStdout` | [provider-switch](tests/reference/provider-switch.test.mjs); ограничения ниже |
| Нативная цель Codex в Telegram | [`adapters/codex-app-server.mjs`](adapters/codex-app-server.mjs) ведёт цепочку цели внутри одного процесса | [app-server](tests/codex-app-server.test.mjs), [темы и очередь](../../tests/codex-goal-telegram.test.mjs) |
| Сохранённый фоновый запрос Codex | [saved-codex](adapters/saved-codex.mjs) → [файловые инструменты](adapters/saved-workspace-tools.mjs) → [проверка путей](adapters/saved-workspace-files.mjs) | [планировщик](../../../../.msb/bot/tests/saved-codex-prompt-action.test.mjs), [права на файлы](tests/saved-codex-workspace.test.mjs) |
| Native Codex config и HTTP transport | [`codex-native.mjs`](codex-native.mjs), [`codex-transport.mjs`](codex-transport.mjs): `ensureCodexStableTransport` | [codex-native](tests/codex-native.test.mjs), [codex-transport](tests/codex-transport.test.mjs) |
| Cursor / Grok Build / Qwen / OpenAI-compatible | [`adapters/cursor.mjs`](adapters/cursor.mjs), [`adapters/grok.mjs`](adapters/grok.mjs), [`adapters/qwen.mjs`](adapters/qwen.mjs), [`adapters/openai.mjs`](adapters/openai.mjs); общие [`run-cli`](adapters/run-cli.mjs), [`stream`](adapters/stream.mjs), [`parse-args`](adapters/parse-args.mjs) | [cursor-adapter](tests/cursor-adapter.test.mjs), [grok-adapter](tests/grok-adapter.test.mjs), [openai-compat](tests/openai-compat.test.mjs), [parse-args](tests/parse-args.test.mjs); отдельного Qwen adapter test нет |

При ошибке Codex текущая сессия сохраняется; запрос с инструментами автоматически
не повторяется в новом thread. Это проверяют [codex-session](tests/codex-session.test.mjs)
и [provider-switch](tests/reference/provider-switch.test.mjs).
При отказе resume без подтверждённого ID и успешного результата подсказка
ведёт в /sessions или /newtask. При переполнении выводится нативная диагностика.
[Ручное сжатие](compact-codex.mjs) использует каталог выбранного проекта для
проверки MCP и возобновления треда. Успех подтверждается событием сжатия
и завершением одного и того же хода в исходной сессии.

При первом ходе Codex сообщает thread ID по событию thread.started до
завершения процесса. Обвязка передаёт его [парсеру ядра](../../../../.msb/bot/src/agent/claude.mjs)
отдельным системным событием. Если ход остановлен, ID доступен в /sessions
для явного выбора. Существующий обработчик завершения хранит active ID
и счётчики отдельно от истории.

Активную цель определяет уведомление `thread/goal/updated`, включая снимок
при возобновлении сессии. Для каждого следующего `turn/started` в том же
треде обвязка обновляет привязку кнопки «Учесть сейчас». До итогового ответа
Telegram использует обычный индикатор работы, а сообщение остаётся
активным элементом очереди. Остановка и таймаут простоя работают и между
нативными ходами. Временный MCP-профиль через `codex exec` использует
обычный одиночный ход. [Протокол Codex](https://learn.chatgpt.com/docs/app-server)

Обычная ошибка после готовых фрагментов передаёт их через системный результат
error_partial. [Ядро](../../../../.msb/bot/src/agent/turn.mjs) сохраняет подтверждённый
ID в истории и передаёт футеру время и измерение текущего хода при его наличии.
[Доставка](../../../../.msb/bot/src/telegram/bot.mjs) применяет прежние обработчики
к подлинному ответу модели. Диагностика CLI добавляется в готовое сообщение после
разбора команд. Журнал сохраняет статус error. [Проверка](tests/reference/provider-switch.test.mjs)
включает длинный вывод, обрыв сети и предупреждение о переполнении.
[Счётчик](../../../../.msb/bot/src/agent/context.mjs) читает тот же нативный
профиль и cwd, с которыми запущен ход. /status разрешает относительный
CODEX_HOME из текущего проекта или базового workspace.

Codex — CLI-провайдер внутри канала `cc`, а не действие OS helper.
OpenClaw/service actions находятся в [core engines](../../../../.msb/bot/src/engines/README.md).
Эталон, состав покрытия и результаты этапов описаны в
[reference README](../../../../.msb/bot/tests/reference/README.md).

## Локальный SSH и управление ботами

[`local-ssh.mjs`](local-ssh.mjs): `installLocalSshFetchPatch` направляет подходящие
constructor-запросы в `handleLocalConstructorRequest`; здесь же находятся
проверка локального адреса, SSH keys/firewall и вызовы управления ботами.
Статус и инструкцию показывает [`ssh-screen.mjs`](integration/ssh-screen.mjs), форму строит
[`menu.mjs`](menu.mjs), а ввод принимает [`handleLocalSshIpMessage`](integration/text-input.mjs).
Проверка — [local-ssh.test.mjs](tests/local-ssh.test.mjs).

## Интеграция Telegram

| Подмодуль | Ответственность |
|---|---|
| [startup](integration/startup.mjs) | `prepare`: одна подготовка PATH, локального SSH, auth gate, hook и [`loadLocalExt`](local-ext.mjs) |
| [update-hook](integration/update-hook.mjs) | Startup owner/closed-core flags; owner guard до callback, отмены форм и текстового ввода; overlay callback → local-ext callback → core passthrough |
| [local-ext](local-ext.mjs) | Пакеты `<root>/local/ext/<id>/`; изоляция ошибок; skip при `msbApi` > контракта |
| [callbacks](integration/callbacks.mjs) | Прежний порядок callback-ветвей; `true` поглощает событие, `false` передаёт его ядру |
| [native-login](integration/native-login.mjs) | `ensureAndReport`, `prepareCodexRuntime`, `connectCodexNative` — прежняя последовательность CLI/native auth |
| [text-input](integration/text-input.mjs) | Ввод локального IP и provider secret; используются общие pending-хранилища из `auth.mjs` / `local-ssh.mjs` |
| [ssh-screen](integration/ssh-screen.mjs) | SSH status presentation; backend не перенесён из `local-ssh.mjs` |
| [actions](integration/actions.mjs) | Запись сохранённого UI-режима |
| [shared](integration/shared.mjs) | `editOrReply`, read-only `readEngine`, CC-only guard и log marker |

При дальнейшем разделении сохранять единственность pending-хранилищ, owner boundary,
захват startup flags и порядок callback-ветвей. Исходники и установленный runtime различаются путями:
[Вход ядра](../../../../tools/release/README.md).

## Источник и выпуск

Обвязка входит в тот же [commit и release](../../../../tools/release/README.md), что ядро
и shared profile. Отдельный старый закрытый bundle не является runtime зависимостью
этого выпуска. Сервис [msb-updates](../../../../overlay/msb-updates/README.md) остаётся отдельным
компонентом; он не заменяет проверку/план текущего JAR1 release.
