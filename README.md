# Open-core Telegram-агент

[Вход ядра](.msb/bot/src/main.mjs) ·
[Границы реализации](.msb/bot/OPEN-CORE.md) · [Сборка и выпуск](tools/release/README.md)

Ветка **`open-core`**: одна исходная база для ядра и CLI-обвязки. Закрытый бандл снят.
Профили `msb` и `jar1` используют один код; отдельная копия исходников под `.iia`
не поддерживается.

## Слои и входы

| Слой | Исходники | Вход / карта |
|---|---|---|
| Открытое ядро | `.msb/bot/src`, `.msb/bot/src/providers` | [index.js](.msb/bot/index.js) → [main](.msb/bot/src/main.mjs) → [Telegram](.msb/bot/src/telegram/README.md) |
| CLI-провайдеры | `.msb/bot/src/providers` | [интеграция](.msb/bot/src/providers/README.md#интеграция-telegram), тот же [index.js](.msb/bot/index.js) |
| Runtime-профиль | `.msb/bot/shared` | [Пути, env aliases и режим OS-движков](.msb/bot/shared/README.md) |
| Выпуск | `tools/release` | [Один commit: код, тесты и инструменты](tools/release/README.md) |
| Старый vendor | `.msb/bot/vendor` | [Эталон пользовательского поведения](.msb/bot/vendor/README.md) |
| Пульт | `.msb/pult` | Веб-панель (в коробке, выкл); sync: `./scripts/sync-pult.sh` |

Ядро запускает Claude, Codex, Cursor, Grok Build и Qwen через общий runner и
совместимый stream-json. Codex — выбор CLI-провайдера; OS helper
`msb-engine` управляет отдельными сервисами и имеет другой маршрут.

## Исходники и установленный код

`msb` по умолчанию использует `~/.msb`, `MSB_*` и native OS-engine routes.
`jar1` сохраняет `~/.iia`, совместимость `IIA_*`, прежние service/data paths и
legacy engine UI без OS-миграции. Правила выбора — в [shared profile](.msb/bot/shared/README.md).
Native auth, конфигурация владельца, сессии и workspace не входят в тиражируемый код.

[Release pipeline](tools/release/README.md) экспортирует код, проверки и инструменты
из одного commit. Поддерживаемый откат — восстановление предыдущего набора кода
из release backup с сохранением текущих данных владельца. Vendor bundle не входит
в runtime выпуска и не используется как путь отката.

## Установка и эксплуатация

- [Bootstrap](bootstrap/README.md) ставит ядро целиком, включая CLI-провайдеры.
  Это отдельная область от обновления уже работающего JAR1.
- [Политика обновлений](bootstrap/UPDATE-POLICY.md): код обновляется отдельно от
  `.env`, workspace, auth и пользовательского состояния.
- [Reference-проверки](.msb/bot/tests/reference/README.md) связывают старый UX с
  настоящими обработчиками нового ядра и показывают границы тестирования.

```bash
sudo ./bootstrap/install.sh ...
```

Служба стартует `bot/index.js`. Отдельного входа и drop-in для провайдеров нет.

## Проверка после выкладки (e2e)

После каждой выкладки на прод — `tools/e2e/after-deploy.sh`: в фоне проходит настоящий путь клиента «Максимум»
(заказ на сайте → VM NetAngels → установка бота → CRM), убирает за собой сервер и тестовые данные и пишет итог владельцу
в Telegram. Подробно — `tools/e2e/README.md`.

## Пульт (в коробке, выкл)

Код: `.msb/pult/` (канон — `msb-pult`, sync: `./scripts/sync-pult.sh`).
Юниты `pult-web` / `pult-collector` ставятся, но не стартуют.
Включение: `/settings` → Системные → Пульт (нужен `PULT_PASSWORD` в переменных окружения бота).

## Что не входит

- Продуктовые проекты и секреты владельца
- Боевой `workspace/`, дневники чатов, skeleton’ы живых ботов
- OpenClaw / R2-backup (отдельные опции платформы)
- Секреты Пульта в чистом bootstrap env (`PULT_*` — только после включения владельцем)

Полная эквивалентность старому ядру не заявлена: [неперенесённые сценарии](.msb/bot/OPEN-CORE.md#границы-реализации)
остаются явными. Каждый единый выпуск требует зафиксированного commit, проверки
артефакта и отдельной выкладки; локальный PASS не является живой Telegram-приёмкой.
