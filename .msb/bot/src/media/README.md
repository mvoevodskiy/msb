# Media / STT

[← Вход ядра](../main.mjs) · [Голос в Telegram ←](../telegram/README.md#голос)

Backend распознавания не отправляет Telegram-сообщения. Он принимает байты,
signal отмены и возвращает полный transcript; download/preview/reply-context
остаются в [telegram/voice.mjs](../telegram/voice.mjs).

| Задача | Функция в [stt.mjs](stt.mjs) | Проверка |
|---|---|---|
| Выбрать provider и env | `resolveSttConfig` | [stt.test.mjs](../../tests/stt.test.mjs) |
| Рассчитать таймаут | `audioTimeoutMs` | [stt.test.mjs](../../tests/stt.test.mjs) |
| Распознать, обработать ошибку/abort | `transcribeVoice` | [stt](../../tests/stt.test.mjs), [voice-lifecycle](../../tests/voice-lifecycle.test.mjs) |
| Скачать Telegram file_id → bytes | [`downloadTelegramFile`](telegram-download.mjs) | [attachments](../../tests/attachments.test.mjs) |

Ключ Deepgram и язык читаются из процесса и текущего бота. Дополнительный бот
того же владельца может использовать настройки `bots/default/.env`. Общий
`<profile.root>/.env` остаётся последним источником.
Явно пустое значение не заменяется fallback-ключом. Заданный `STT_COMMAND`
приоритетнее Deepgram; он запускается без shell с временным OGG и cleanup.
Deepgram использует `nova-3`, `audio/ogg` (или переданный `contentType`),
`smart_format`, `punctuate`, язык `ru` по умолчанию; таймаут 60 с + 30 с/MiB,
максимум 300 с.

Отсутствие настройки возвращается как `STT_NOT_CONFIGURED`, чтобы Telegram
показал прежний onboarding. Поздний результат после abort не передаётся модели.
Тесты используют synthetic keys/fake HTTP; качество распознавания настоящего
аудио и живой аккаунт проверяются отдельно. Подготовка photo/video/document
и исходящие маркеры принадлежат [telegram/attachments](../telegram/attachments.mjs)
и [telegram/send-media](../telegram/send-media.mjs).
