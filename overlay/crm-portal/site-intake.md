# Приём заявок с сайта Aide

Договорённость с сайтом 01.12.2026. Текст тот же, что в `aidewin/knowledge/site-crm.md`. Рабочая CRM ещё не развёрнута. Код приёма в `overlay/crm-portal/`. Обычная установка его не включает: путь к `register.mjs` передаётся в `CRM_EXTENSIONS` только при публикации Портала. Проверка: `tests/site-order.test.mjs`.

`POST /api/site/orders` с `Authorization: Bearer SITE_INTAKE_TOKEN`.

Оплата: `kind=payment`, `name`, `contact`, `tariffId` (`start|full|max`), `offerAccepted`, `privacyAccepted`, `subscriptionAccepted`. Без согласия на подписку заявка всё равно создаётся и открывает банк. `subscriptionAccepted: true` передаёт `recurrent: true`, иначе платёж разовый и карта не сохраняется. Сразу создаются клиент, установка `awaiting_payment` и `portal_payment_requests`. `tariff_activate` здесь не ставится: срок начнётся, когда бот будет установлен. Дальше, если задан Портал, `POST /v1/payments/tbank/init` с `defer: true`. Терминал задаёт `payments.live` в `content/site.yaml`: `false` — песочница (`TBANK_SANDBOX` не `false`), `true` — боевой (`TBANK_SANDBOX=false`, ключ не DEMO).

Возврат или отмена: `kind=appeal`, `name`, `contact`, `note`. Банк не вызывается.

Бизнес: `kind=business`, без банка, статус `lead`, заявка всё равно создаётся.

`POST /api/site/orders/:id/sync` спрашивает Портал. На `confirmed` статус становится `paid`. Задание включения тарифа ставит Портал, источник `auto`.

Номер карты не принимается.
