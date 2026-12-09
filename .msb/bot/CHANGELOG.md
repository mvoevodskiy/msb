# Журнал open-core

Краткий журнал изменений runtime-кода. Подробности — в коммитах `open-core`.

## 2026-12-10

- Telegram Rich Messages (Bot API 10.1): содержательный ответ с заголовком, списком или таблицей уходит через `sendRichMessage`. Короткие ответы остаются на classic HTML. Отдельного переключателя нет.
- Ошибка API и превышение лимитов откатываются на прежнюю HTML-доставку, текст не теряется.
- Медиа посреди того же rich-сообщения — следующий шаг. Маркеры `[ФОТО:]` по-прежнему уходят отдельными сообщениями.

## 2026-11-16 · 38c681c / ee42507

- quiet saved-prompt: trim owner report; skip delivery banner
- Telegram HTML: unwrap ```html fences; digests without publish-banner
