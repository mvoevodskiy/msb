# Приём заявок с сайта Aide

Договорённость с сайтом 01.12.2026. Текст тот же, что в `aidewin/knowledge/site-crm.md`. Рабочая CRM ещё не развёрнута. Код приёма в `overlay/crm-portal/`. Обычная установка его не включает: путь к `register.mjs` передаётся в `CRM_EXTENSIONS` только при публикации Портала. Проверка: `tests/site-order.test.mjs`.

`POST /api/site/orders` с `Authorization: Bearer SITE_INTAKE_TOKEN`.

Оплата: `kind=payment`, `name`, `contact`, `tariffId` (`start|full|max`), `offerAccepted`, `privacyAccepted`, `subscriptionAccepted`. Без согласия на подписку заявка всё равно создаётся и открывает банк. `subscriptionAccepted: true` передаёт `recurrent: true`, иначе платёж разовый и карта не сохраняется. Сразу создаются клиент, установка `awaiting_payment` и `portal_payment_requests`. `tariff_activate` здесь не ставится: срок начнётся, когда бот будет установлен. Дальше, если задан Портал, `POST /v1/payments/tbank/init` с `defer: true`. Терминал задаёт `payments.live` в `content/site.yaml`: `false` — песочница (`TBANK_SANDBOX` не `false`), `true` — боевой (`TBANK_SANDBOX=false`, ключ не DEMO).

Возврат или отмена: `kind=appeal`, `name`, `contact`, `note`. Банк не вызывается.

Бизнес: `kind=business`, без банка, статус `lead`, заявка всё равно создаётся.

`POST /api/site/orders/:id/sync` спрашивает Портал. На `confirmed` карточка берёт статус ветки: `awaiting_host_token` для «Старта» и «Полного», `creating` или `no_server` для «Максимума». Без ветки статус по-прежнему `paid`. Срок тарифа открывает Портал, когда бот уже стоит.

`POST /api/site/orders/:id/host-token` с `{ "token": "…" }` для «Старта» и «Полного». Ключ уходит в Портал и в текст заявки не пишется. Портал проверяет его обменом NetAngels и кладёт в секрет установки.

`POST /api/site/orders/:id/host-offer` возвращает публичный SSH-ключ и команду. Команда добавляет ключ и сообщает IP этого заказа. `POST /api/site/orders/:id/host-address` с `{ "host": "…" }` — если ключ клиент поставил сам.

`POST /api/site/orders/:id/bot-token` с `{ "token": "…" }`. На «Максимуме» `{ "skip": true }` берёт бота из пула. Токен в текст заявки не пишется.

Номер карты не принимается.
