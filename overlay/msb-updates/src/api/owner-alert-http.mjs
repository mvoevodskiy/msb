// Сообщение владельцу в его Telegram-тему (OWNER_ALERT_CHAT_ID/THREAD_ID, бот TG_CRM_BOT) от служебных скриптов,
// например tools/e2e/after-deploy.sh. Токен бота не покидает Портал. Вход: сервисный токен.
// Проверка: tests/owner-alert-http.test.mjs.

import { serviceActor } from '../jobs/http.mjs';
import { readJsonBody, sendJson } from '../util.mjs';

export async function handleOwnerAlert(req, res, url, ctx) {
  if (url.pathname !== '/v1/admin/owner-alert') return false;
  if (req.method !== 'POST') { sendJson(res, 405, { error: 'method_not_allowed' }); return true; }
  if (!serviceActor(ctx, req)) { sendJson(res, 401, { error: 'unauthorized' }); return true; }
  const body = await readJsonBody(req);
  const text = String(body.text || '').trim();
  const key = String(body.key || '').trim().slice(0, 120);
  if (!text || !key) { sendJson(res, 400, { error: 'bad_alert' }); return true; }
  if (!ctx.alertOwner) { sendJson(res, 503, { error: 'alert_off' }); return true; }
  sendJson(res, 200, await ctx.alertOwner('script:' + key, text.slice(0, 3500)));
  return true;
}
