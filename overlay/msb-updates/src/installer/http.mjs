// HTTP действий установщика для CRM. Токен бота и токен площадки в ответ не входят.
// Вход: запрос с токеном сервиса. Выход: состояние установки. Проверка: tests/installer-actions.test.mjs.

import { serviceActor } from '../jobs/http.mjs';
import { readJsonBody, sendJson } from '../util.mjs';
import { createInstallerActions } from './actions.mjs';

const SSH_USER = /^[a-z_][a-z0-9_-]{0,31}$/;

const STATUS = {
  not_found: 404,
  no_host: 409,
  no_server: 409,
  confirm_required: 400,
  bad_token: 400,
  bad_admin: 400,
  bad_platform_token: 400,
  bot_token_refused: 400,
  bad_provider: 400,
  bad_host: 400,
  bad_user: 400,
  bad_reinstall: 400,
  bad_restore: 400,
  bad_action: 400,
  no_admin: 503,
  bad_reason: 400,
  archive_blocked: 409,
  hoster_unreachable: 502,
  no_platform_token: 409,
  unsupported_hoster: 409,
  check_unavailable: 503,
  ssh_unavailable: 503,
  not_our_server: 409,
  archived_readonly: 409,
  server_gone: 409,
  bad_agent: 400,
  bad_seat: 400,
  no_auth_slot: 409,
  slot_unavailable: 409,
  agent_already_assigned: 409,
  agent_auth_unavailable: 503,
  agent_auth_delivery_failed: 502,
  operation_running: 409,
  no_release: 409,
};

export async function handleInstaller(req, res, url, ctx) {
  const { pathname } = url;
  if (pathname !== '/v1/install/actions' && pathname !== '/v1/install/installations' && pathname !== '/v1/install/access-script') {
    return false;
  }
  if (!ctx.clients || !ctx.intents || !ctx.worker || !ctx.secretBox) {
    sendJson(res, 503, { error: 'installer_unavailable' });
    return true;
  }
  if (!serviceActor(ctx, req)) {
    sendJson(res, 401, { error: 'unauthorized' });
    return true;
  }
  const actions = createInstallerActions(ctx);
  try {
    if (req.method === 'GET' && pathname === '/v1/install/installations') {
      const installations = await actions.list();
      sendJson(res, 200, { installations, latestCoreVersion: installations.find((i) => i.latestCoreVersion)?.latestCoreVersion || null });
      return true;
    }
    if (req.method === 'GET' && pathname === '/v1/install/access-script') {
      // Публичный ключ Портала для authorized_keys на сервере клиента (CRM показывает его оператору).
      const username = String(url.searchParams.get('user') || 'root').trim() || 'root';
      if (!SSH_USER.test(username)) {
        sendJson(res, 400, { error: 'bad_user' });
        return true;
      }
      sendJson(res, 200, {
        username,
        public_key: String(ctx.worker.getPublicKey?.() || '').trim(),
        script: ctx.accessScript ? ctx.accessScript(username) : '',
      });
      return true;
    }
    if (req.method === 'POST' && pathname === '/v1/install/actions') {
      const body = await readJsonBody(req);
      sendJson(res, 200, await actions.run(body));
      return true;
    }
  } catch (err) {
    sendJson(res, STATUS[err.code] || 400, { error: err.code || 'bad_action', ...(Array.isArray(err.blockers) ? { blockers: err.blockers } : {}) });
    return true;
  }
  return false;
}
