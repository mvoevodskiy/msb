# Вход агентов прямо на сервере (из CRM)

Статус: проект (16.12.2026). Запрос Михаила: авторизацию агентов не загружать файлами с локального ПК,
а запускать вход (`cursor-agent login` и аналоги) на сервере; оператору CRM выдавать ссылку, код, QR
и прочее, что нужно для входа. Всё — из веб-интерфейса CRM, с телефона тоже.

## 1. Как сейчас (as-is)

- Агенты: cursor, grok, codex, claude — `overlay/msb-updates/src/pools/agent-auth.mjs` (AGENT_AUTH).
  | агент | файлы (от HOME) | обязательный | команда входа в AGENT_AUTH.login |
  |---|---|---|---|
  | cursor | .config/cursor/auth.json, .cursor/cli-config.json (только ключ authInfo) | .config/cursor/auth.json | agent login / cursor-agent login |
  | grok | .grok/auth.json | то же | grok login --device-auth |
  | codex | .codex/auth.json | то же | codex login --device-auth |
  | claude | .claude/.credentials.json | то же | claude (интерактивно /login) |
- Хранилище: `<data>/pools/auths/auth_<id>/` (0700): meta.json + home/ с файлами 0600. Шифрования нет,
  защита — права ФС и том Портала. Состояния: available → assigned → (возврат) available; dirty.
  Удаление переносит в auths-removed/.
- Загрузка сегодня: (а) `bin/agent-auth.mjs login` на ПК владельца — вход под временным HOME
  (NO_OPEN_BROWSER=1, BROWSER=echo), затем POST /v1/pools/auths; (б) вкладка CRM «Пул → Агенты»
  (`PortalAuthsPane.tsx`) — выбор JSON-файлов с устройства и POST /api/portal/auths → Портал.
  Оба пути требуют, чтобы вход уже был сделан на каком-то ПК. С телефона это фактически невозможно.
- Выдача: при установке (`payments/provision.mjs`) пул выдаёт свободный слот на установку,
  `ssh/agent-auth-remote.mjs` кладёт файлы в HOME пользователя установки (client или s<id>) через stdin SSH;
  при возврате/архиве — pull (останавливает ботов, забирает свежие токены, merge) и wipe.
- API: Портал `/v1/pools/auths` (GET/POST, /release, /remove); CRM-прокси `/api/portal/auths*` в
  `overlay/crm-portal/register.mjs`. Роль: auth (оператор и админ).
- Образ Портала (`deploy/Dockerfile`, node:22-bookworm-slim) CLI агентов не содержит.

## 2. Как входит каждый агент без браузера на сервере (проверено 16.12.2026)

| агент | команда | что выдаёт | что нужно от человека | куда ложатся учётные данные |
|---|---|---|---|---|
| cursor (2026.12.14) | NO_OPEN_BROWSER=1 cursor-agent login | строка «Open a browser and navigate to this link: https://cursor.com/loginDeepControl?challenge=…&uuid=…&mode=login&redirectTarget=cli…»; CLI сам опрашивает сервер Cursor, localhost-колбэк не нужен | открыть ссылку на любом устройстве, войти, подтвердить | .config/cursor/auth.json (+ authInfo в .cursor/cli-config.json) |
| codex (0.114) | codex login --device-auth | ссылка https://auth.openai.com/codex/device и одноразовый код XXXX-XXXX, «expires in 15 minutes» | открыть ссылку, ввести код | .codex/auth.json |
| grok | grok login --device-auth (алиас --device-code) | device-code: ссылка + код (формат — проверить на установленном grok) | открыть, ввести код | .grok/auth.json (refresh-токен, авто-обновление) |
| claude | claude setup-token (или /login в TUI) | ссылка OAuth; после входа страница показывает код, который надо ВСТАВИТЬ обратно в CLI | открыть ссылку, скопировать код, вставить в CRM | setup-token печатает долгий токен (≈1 год, переменная CLAUDE_CODE_OAUTH_TOKEN), файл не пишет; /login пишет .claude/.credentials.json |

Вывод: cursor, codex, grok — «показал ссылку/код → ждём»; claude — единственный, кому нужен ввод обратно.
Все CLI рисуют вывод с ANSI-цветами и ведут себя как TUI — запускать под pty (`script -qfc` или node-pty) и
вычищать ESC-последовательности перед разбором.

## 3. Где запускать вход

Варианты:
1. В контейнере Портала на .202, временный HOME на сессию — **рекомендуется**. Слоты пула не привязаны к
   серверу до выдачи, файлы и так хранятся на Портале; сервер клиента может ещё не существовать.
2. На сервере клиента по SSH — только для «привязанного» входа (личный аккаунт клиента, тариф «Полный»
   со своим сервером). Второй этап, тот же автомат, другой исполнитель (ssh-runner).
3. Отдельный контейнер-сайдкар `msb-agent-login` без секретов Портала — лучшая изоляция, но лишний
   сервис. Вернуться к нему, если CLI агентов окажутся тяжёлыми или «шумными».

Изоляция для варианта 1: HOME = `/run/msb-login/<session>` (tmpfs, 0700), окружение — только PATH, HOME, LANG,
TERM, NO_OPEN_BROWSER=1, BROWSER=echo (никаких PORTAL_*, DB, ключей хостера); cwd = HOME; таймаут и kill
группы процессов; по завершении каталог удаляется (rm -rf), в журнал — только id сессии и исход.
CLI ставятся в образ Портала фиксированными версиями (cursor-agent через install-скрипт, @openai/codex,
grok, @anthropic-ai/claude-code); обновление — пересборкой образа.

## 4. Проект

### Автомат сессии входа
```
starting ──(CLI запущен)──▶ awaiting_user {url, code?, expires_at, needs_input?}
awaiting_user ──(для claude: оператор прислал код)──▶ verifying
awaiting_user/verifying ──(CLI exit 0 и есть обязательный файл)──▶ success {auth_id}
любое ──(exit≠0 / нет файла / ошибка разбора)──▶ failed {reason}
awaiting_user ──(истёк срок: codex 15 мин, остальные 10 мин по умолчанию)──▶ expired
любое незавершённое ──(оператор нажал «Отменить»)──▶ cancelled
```
Терминальные состояния хранятся 24 ч в памяти/JSON (без секретов) для истории и аудита.

### Разбор вывода
Таблица шаблонов в AGENT_AUTH[agent].loginFlow: {args, env, urlRe, codeRe, expiresRe, needsInput}.
- cursor: url = /https://cursor.com/loginDeepControlS+/
- codex: url = /https://auth.openai.com/codex/device/, code = /[A-Z0-9]{4}-[A-Z0-9]{4,5}/, expires = /expires in (d+) minutes/
- grok: url/код уточнить на реальном выводе (тест-фикстура)
- claude: url = /https://claude.ai/oauth/authorizeS+/, needsInput = true; код пишется в stdin pty.
Если за 30 с шаблон не найден — failed: unparsed_output (в журнал — вывод без URL-параметров и кодов).

### API Портала (новое)
- POST /v1/pools/auths/login {agent, label} → {session_id, state}
- GET  /v1/pools/auths/login/:id → {state, agent, url?, code?, expires_at?, needs_input, auth_id?, error?}
- POST /v1/pools/auths/login/:id/input {code} — только для needs_input
- POST /v1/pools/auths/login/:id/cancel
CRM-прокси: те же пути под /api/portal/auths/login*. Ссылка и код отдаются только инициатору сессии
(created_by), в списках — только состояние.

### Сохранение результата
При exit 0: cleanFiles(agent, файлы из временного HOME) → тот же путь, что POST /v1/pools/auths
(store.add), merge для cursor-cli-config, label из формы. Для claude setup-token: новый вид файла
`.claude/oauth-token` (или запись токена в .credentials.json — решить, см. вопросы) и доставка через env
CLAUDE_CODE_OAUTH_TOKEN в юнит бота.
Повторный вход для существующего слота («Перелогинить auth_x», если токен протух / dirty) — тот же
механизм с target_id: файлы заменяют содержимое слота, слот остаётся в своём состоянии; для assigned —
после замены запускается deliver на сервер установки.

### Опрос
Polling раз в 2 с, пока окно открыто (SSE не нужен: CRM уже живёт на fetch, на телефоне polling надёжнее
при сворачивании вкладки). Сервер держит процесс независимо от того, смотрит ли кто-то.

### Ограничения и аудит
- Не больше 1 активной сессии на агента и 3 всего; новый запуск того же агента тем же человеком отменяет старый.
- Жёсткий таймаут 15 мин, мягкий — по expires из вывода.
- Аудит: кто, когда, агент, label, исход, auth_id, длительность. Без URL-параметров, кодов, токенов.
- Роль: запуск входа — оператор и администратор (как и остальные действия с авторизациями агентов
  `/api/portal/auths*`; решение владельца 16.12.2026, прежнее «только admin» отменено);
  просмотр пула — как сейчас.

### Интерфейс (Пул → Агенты)
Кнопка «Войти на сервере» → лист: выбор агента (чипы), метка → «Начать». Экран сессии:
- крупная кнопка «Открыть ссылку» (на телефоне откроет браузер того же устройства),
- QR-код из URL (генерируется в браузере, библиотека qrcode/ qrcode-generator; на ПК — чтобы отсканировать
  телефоном),
- код крупным моноширинным шрифтом + «Копировать», таймер «осталось 12:31»,
- для claude — поле «Вставьте код со страницы» + «Отправить»,
- «Отменить». На success — зелёная карточка «Добавлено auth_xxx (метка)», слот сразу в списке.
Загрузка файлов остаётся как запасной путь под «Ещё».

## 5. Риски
- Вывод CLI меняется между версиями → фикстуры в тестах + failed: unparsed_output с понятным текстом;
  версии CLI зафиксированы в образе.
- Cursor/OpenAI могут связать сессию с IP .202 и при доставке на сервер клиента (другой IP) потребовать
  повторный вход — проверить на первом реальном слоте.
- Device-code фишинг: код показывается только инициатору; в журнал не пишется.
- Хранение без шифрования (как сейчас) — отдельная задача: шифровать home/ ключом из env Портала.
- Обновление токенов: при выдаче нескольких серверов с одной учёткой refresh-токен может «перехватываться»
  — сохраняем текущую схему 1 слот = 1 установка.
- Размер образа Портала растёт (CLI ~100–300 МБ).
- Условия использования подписок агентов (общая учётка на клиента) — вопрос бизнеса, не техники.

## 6. План работ
1. AGENT_AUTH.loginFlow + чистый парсер вывода с фикстурами реального вывода cursor/codex (+grok, claude) — тесты.
2. login-runner.mjs: pty (node-pty или script), временный HOME в tmpfs, чистое окружение, таймауты, kill, уборка.
3. Менеджер сессий + API Портала + аудит + лимиты; сохранение через store.add / замена слота.
4. CLI агентов в Dockerfile Портала, tmpfs в compose.yaml; выкладка с --no-deps, бэкап.
5. CRM-прокси (admin) + экран сессии в PortalAuthsPane (QR, код, таймер, ввод для claude), мобильная вёрстка.
6. Перелогин существующего слота + доставка на сервер для assigned.
7. Проверка на проде: реальный вход cursor и codex с телефона, слот выдаётся в e2e.
8. Этап 2: вход на сервере клиента по SSH (ssh-runner) для личных учёток.
