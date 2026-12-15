# Приём заявок с сайта Aide

Договорённость с сайтом 01.12.2026. Текст тот же, что в `aidewin/knowledge/site-crm.md`. Рабочая CRM ещё не развёрнута. Код приёма в `overlay/crm-portal/`. Обычная установка его не включает: путь к `register.mjs` передаётся в `CRM_EXTENSIONS` только при публикации Портала. Проверка: `tests/site-order.test.mjs`.

`POST /api/site/orders` с `Authorization: Bearer SITE_INTAKE_TOKEN`.

Оплата: `kind=payment`, `name`, `contact`, `tariffId` (`start|full|max`), `offerAccepted`, `privacyAccepted`, `subscriptionAccepted`. Без согласия на подписку заявка всё равно создаётся и открывает банк. `subscriptionAccepted: true` передаёт `recurrent: true`, иначе платёж разовый и карта не сохраняется. Сразу создаются клиент, установка `awaiting_payment` и `portal_payment_requests`. `tariff_activate` здесь не ставится: срок начнётся, когда бот будет установлен. Дальше, если задан Портал, `POST /v1/payments/tbank/init` с `defer: true`. Терминал задаёт `payments.live` в `content/site.yaml`: `false` — песочница (`TBANK_SANDBOX` не `false`), `true` — боевой (`TBANK_SANDBOX=false`, ключ не DEMO).

Возврат или отмена: `kind=appeal`, `name`, `contact`, `note`. Банк не вызывается.

Бизнес: `kind=business`, без банка, статус `lead`, заявка всё равно создаётся.

`POST /api/site/orders/:id/sync` спрашивает Портал. На `confirmed` карточка берёт статус ветки: `awaiting_server` для «Старта» и «Полного», `creating` или `no_server` для «Максимума». Без ветки статус по-прежнему `paid`. Срок тарифа открывает Портал, когда бот уже стоит.

`POST /api/site/orders/:id/host-token` с `{ "token": "…" }` для «Старта» и «Полного». Ключ уходит в Портал и в текст заявки не пишется. Портал проверяет его обменом NetAngels и кладёт в секрет установки.

`POST /api/site/orders/:id/host-offer` возвращает публичный SSH-ключ и команду. Команда добавляет ключ и сообщает IP этого заказа. `POST /api/site/orders/:id/host-address` с `{ "host": "…" }` — если ключ клиент поставил сам.

`POST /api/site/orders/:id/bot-token` с `{ "token": "…" }`. На «Максимуме» `{ "skip": true }` берёт бота из пула. Токен в текст заявки не пишется.

Номер карты не принимается.

После установки бота статус — `ready`, в ответе sync есть `startLink` (одноразовая ссылка `t.me/<бот>?start=<OTT>`, пока владелец не привязан), `botLink` и `botUsername`. Карточка CRM переходит в `active`, когда Портал открыл срок тарифа.

Внешняя оплата (не рубли): `POST /api/site/external-orders` создаёт карточку `awaiting_payment`. Сотрудник подтверждает оплату `POST /api/portal/installations/:id/external-paid` — Портал (`/v1/payments/external-confirm`) записывает подтверждённую строку и запускает ту же ветку установки, после чего шаги host-token, host-address и bot-token работают как для рублёвого заказа.

Приём с сайта ограничен по адресу: 300 запросов в минуту, неверный токен — 20 попыток за 15 минут. Путь `/api/site/` должен быть в CRM_BEARER_API_PREFIXES; ядро CRM добавляет его само, когда задан SITE_INTAKE_TOKEN.

Ссылка-приглашение для оплаты вне сайта (MSB-12). Создаёт сотрудник: `POST /api/portal/invites` (сессия CRM) с `tariffId`, необязательными `note`, `ref` (код сервера r-…) и `days` (1–90, по умолчанию PORTAL_INVITE_DAYS или 14). В CRM появляется пустая персона «Приглашение: <заметка>» и установка `invited`. Токен — 32 случайных байта, в базе только sha256; ответ содержит ссылку `SITE_PUBLIC_URL/invite/<токен>` один раз. `GET /api/portal/invites` — состояния (open, filling, completed, expired, form_expired, revoked), `POST /api/portal/invites/:id/revoke` — отзыв. Сайт открывает ссылку через `POST /api/site/invites/open` с `{token}`: токен гасится атомарно, любая причина отказа даёт один и тот же ответ 404. После открытия на анкету 48 часов: `sync` отдаёт `awaiting_contact` (потом `invite_expired`), анкета — `POST /api/site/orders/:id/contact` с `name`, `email`, `telegram`, `offerAccepted`, `privacyAccepted`. Она заполняет персону, переименовывает её, пишет заявку и вызывает `external-confirm` Портала (с `reserve_ref` и почтой): дальше те же шаги host-token, host-address, bot-token. CLI: `bin/invite.mjs`. Проверка: tests/invite.test.mjs, invite-http.test.mjs, invite-cli.test.mjs.


## Экран CRM «Клиенты и ссылки»

В CRM (telegram-bot-crm, `web/src/PortalClientsPage.tsx`) пункт меню со значком ссылки, адрес `/?page=invites`. Три вкладки:
- «Клиенты» — все установки Портала с тарифом, статусом, сервером, историей; действия: обновить состояние, проверить оплату, подтвердить оплату вне банка (`external-paid`), отозвать ссылку, удалить тестовые данные (`purge-test`, только TEST/e2e). Сервер, бот и оплата — в разделе «Установки».
- «Ссылки» — создание приглашения (тариф, заметка, срок, для «Максимума» бронь сервера пула или код r-…), ссылка показывается один раз с кнопками «Копировать»/«Поделиться», список со статусами и отзыв.
- «Брони» — серверы пула: забронировать свободный и получить ссылку сайта с `?ref=` (`POST /api/portal/refs`), заменить или снять бронь (`POST /api/portal/refs/drop`). Это замена `bin/ref-link.mjs`.
CLI `bin/invite.mjs` остаётся для скриптов, но для работы не нужен.
