# Сайт и CRM

Договорённость 01.12.2026. Рабочей CRM ещё нет. Сайт уже говорит этим форматом. Карта на сайт и в CRM не передаётся.

## Заявка

`POST {CRM_BASE_URL}/api/site/orders`

Заголовок: `Authorization: Bearer {SITE_INTAKE_TOKEN}`. Сессия сотрудника не нужна. Проверка Origin для этого вызова пропускается, если bearer совпал.

Оплата:

```json
{"kind":"payment","name":"Имя","contact":"почта или Telegram","tariffId":"start|full|max","offerAccepted":true,"privacyAccepted":true,"subscriptionAccepted":true}
```

Сразу пишутся клиент, установка со статусом `awaiting_payment` и строка `portal_payment_requests`. Задание `tariff_activate` на этом шаге не ставится. Если Портал подключён, CRM вызывает `POST /v1/payments/tbank/init` с `tariff_id`, `installation_id`, `success_url`, `fail_url`. Банк выбирает портал. `payments.live: false` в `content/site.yaml` — песочница (`TBANK_SANDBOX` не `false`, ключи `TBANK_SANDBOX_*` в `site/payments.env`). `payments.live: true` — боевой терминал, `TBANK_SANDBOX=false`.

Ответ `201`: `installationId`, `requestId`, `status`, `paymentUrl`, `bank`.

Бизнес, без оплаты:

```json
{"kind":"business","name":"Имя","contact":"контакт","note":"задача","offerAccepted":true,"privacyAccepted":true}
```

Статус установки `lead`. Ссылка банка пустая. Строка заявки создаётся сразу.

Возврат или отмена подписки, без оплаты:

```json
{"kind":"appeal","name":"Имя","contact":"контакт","note":"Отменить подписку"}
```

Оферта для этого обращения не требуется. Банк не вызывается.

Поля карты (`pan`, `cvv`, `card`) отклоняются.

## После оплаты

`POST {CRM_BASE_URL}/api/site/orders/{installationId}/sync`

CRM вызывает `POST /v1/payments/tbank/sync`. При `confirmed` статус установки становится `paid`. Портал на `CONFIRMED` сам ставит `tariff_activate` с `source: auto` и завершает задание. CRM вторую очередь не ведёт.

Ответ: `installationId`, `status`, `automation`.

## Окружение

Сайт: `CRM_BASE_URL`, `CRM_SITE_TOKEN`, `CRM_ORIGIN`.

CRM: `SITE_INTAKE_TOKEN` равен токену сайта, `SITE_PUBLIC_URL`, `PORTAL_JOBS_URL`, `PORTAL_SERVICE_TOKEN`.

Пока CRM нет, сайт отвечает «Приём заявок не настроен» и заявку не выдумывает.
