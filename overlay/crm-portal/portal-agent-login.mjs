/** Вход агента прямо на сервере Портала из CRM (docs/agent-login-on-server.md в msb).
 * CRM-прокси /api/portal/auths/login* → Портал /v1/pools/auths/login*.
 * actor всегда берётся из вошедшего сотрудника CRM (crm:<id пользователя>), значение клиента не используется:
 * Портал отдаёт ссылку и код только инициатору сессии. Ссылка, код и введённый код нигде не журналируются.
 * Коды и статусы ошибок Портала передаются как есть ({ error: <код>, code: <код> }).
 * Вызывает register.mjs. Проверка: tests/agent-login-proxy.test.mjs. */

const SESSION_ID = /^[A-Za-z0-9_-]{4,80}$/;
const LOGIN_ROLES = new Set(['admin', 'operator']);

export function mountAgentLogin(app, { config, auth, apiError, fetchImpl = fetch }) {
  const baseUrl = String(config.portalJobsUrl || '').replace(/\/+$/, '');
  const token = config.portalServiceToken || '';

  const staff = (req, _res, next) => (LOGIN_ROLES.has(req.user?.role) ? next() : next(apiError(403, 'FORBIDDEN', 'Вход агента запускают оператор и администратор.')));
  const actorOf = (req) => 'crm:' + String(req.user.id);

  async function forward(res, method, path, body) {
    res.set('Cache-Control', 'no-store');
    if (!baseUrl) return res.status(503).json({ error: 'portal_off', code: 'portal_off' });
    let response;
    try {
      response = await fetchImpl(baseUrl + path, {
        method,
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30000),
      });
    } catch {
      return res.status(502).json({ error: 'portal_unreachable', code: 'portal_unreachable' });
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const code = typeof data?.error === 'string' ? data.error : (typeof data?.code === 'string' ? data.code : 'portal_failed');
      return res.status(response.status).json({ error: code, code });
    }
    return res.status(response.status).json(data);
  }

  const sessionPath = (req) => {
    const id = String(req.params.id || '');
    return SESSION_ID.test(id) ? '/v1/pools/auths/login/' + id : null;
  };
  const withActor = (path, actor) => path + '?actor=' + encodeURIComponent(actor);

  app.post('/api/portal/auths/login', auth, staff, async (req, res) => {
    const body = req.body || {};
    const out = { agent: typeof body.agent === 'string' ? body.agent : '', actor: actorOf(req) };
    if (typeof body.label === 'string') out.label = body.label;
    const authId = body.authId ?? body.auth_id;
    if (typeof authId === 'string' && authId) out.authId = authId;
    await forward(res, 'POST', '/v1/pools/auths/login', out);
  });
  app.get('/api/portal/auths/login', auth, staff, async (req, res) => {
    await forward(res, 'GET', withActor('/v1/pools/auths/login', actorOf(req)));
  });
  app.get('/api/portal/auths/login/:id', auth, staff, async (req, res) => {
    const path = sessionPath(req);
    if (!path) return res.status(404).json({ error: 'not_found', code: 'not_found' });
    await forward(res, 'GET', withActor(path, actorOf(req)));
  });
  app.post('/api/portal/auths/login/:id/input', auth, staff, async (req, res) => {
    const path = sessionPath(req);
    if (!path) return res.status(404).json({ error: 'not_found', code: 'not_found' });
    await forward(res, 'POST', path + '/input', { code: typeof req.body?.code === 'string' ? req.body.code : '', actor: actorOf(req) });
  });
  app.post('/api/portal/auths/login/:id/cancel', auth, staff, async (req, res) => {
    const path = sessionPath(req);
    if (!path) return res.status(404).json({ error: 'not_found', code: 'not_found' });
    await forward(res, 'POST', path + '/cancel', { actor: actorOf(req) });
  });
}
