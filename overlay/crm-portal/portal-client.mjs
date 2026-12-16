/** Клиент сервиса заданий. CRM не ведёт вторую очередь и не говорит с банком.
 * Вызывает portal-desk.mjs. Проверка: tests/portal-desk.test.mjs. */

export function createPortalClient({ baseUrl, token, fetchImpl = fetch }) {
  async function call(path, options = {}) {
    const response = await fetchImpl(`${baseUrl}${path}`, {
      ...options,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...(options.headers || {}),
      },
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(body.error || 'portal_failed');
      error.code = body.error || 'portal_failed';
      error.status = response.status;
      if (Array.isArray(body.blockers)) error.blockers = body.blockers;
      throw error;
    }
    return body;
  }

  return {
    enqueue: (job) => call('/v1/jobs', { method: 'POST', body: JSON.stringify(job) }),
    subscription: (installationId) => call(`/v1/jobs/installations/${encodeURIComponent(installationId)}`),
    installations: () => call('/v1/install/installations'),
    notices: () => call('/v1/jobs/notices?subscriptions=1'),
    installer: (body) => call('/v1/install/actions', { method: 'POST', body: JSON.stringify(body) }),
    accessScript: (user) => call(`/v1/install/access-script?user=${encodeURIComponent(user || 'root')}`),
    pay: (body) => call('/v1/payments/tbank/init', { method: 'POST', body: JSON.stringify(body) }),
    hostToken: (body) => call('/v1/payments/host-token', { method: 'POST', body: JSON.stringify(body) }),
    hostOffer: (body) => call('/v1/payments/host-offer', { method: 'POST', body: JSON.stringify(body) }),
    hostAddress: (body) => call('/v1/payments/host-address', { method: 'POST', body: JSON.stringify(body) }),
    botToken: (body) => call('/v1/payments/bot-token', { method: 'POST', body: JSON.stringify(body) }),
    grant: (body) => call('/v1/jobs/grants', { method: 'POST', body: JSON.stringify(body) }),
    syncPayment: (body) => call('/v1/payments/tbank/sync', { method: 'POST', body: JSON.stringify(body) }),
    refund: (body) => call('/v1/payments/tbank/refund', { method: 'POST', body: JSON.stringify(body) }),
    unbind: (body) => call('/v1/payments/tbank/unbind', { method: 'POST', body: JSON.stringify(body) }),
    confirmExternal: (body) => call('/v1/payments/external-confirm', { method: 'POST', body: JSON.stringify(body) }),
    pools: () => call('/v1/pools'),
    poolList: (kind) => call('/v1/pools/' + encodeURIComponent(kind)),
    poolAdd: (kind, body) => call('/v1/pools/' + encodeURIComponent(kind), { method: 'POST', body: JSON.stringify(body) }),
    poolRelease: (body) => call('/v1/pools/release', { method: 'POST', body: JSON.stringify(body) }),
    poolRemove: (body) => call('/v1/pools/remove', { method: 'POST', body: JSON.stringify(body) }),
    poolPlatform: () => call('/v1/pools/platform'),
    setPoolPlatform: (body) => call('/v1/pools/platform', { method: 'POST', body: JSON.stringify(body) }),
    clearPoolPlatform: () => call('/v1/pools/platform', { method: 'DELETE' }),
    auths: () => call('/v1/pools/auths'),
    authAdd: (body) => call('/v1/pools/auths', { method: 'POST', body: JSON.stringify(body) }),
    authRelease: (body) => call('/v1/pools/auths/release', { method: 'POST', body: JSON.stringify(body) }),
    authRemove: (body) => call('/v1/pools/auths/remove', { method: 'POST', body: JSON.stringify(body) }),
    tokens: () => call('/v1/admin/tokens'),
    tokenIssue: (body) => call('/v1/admin/tokens', { method: 'POST', body: JSON.stringify(body) }),
    tokenRevoke: (body) => call('/v1/admin/tokens/revoke', { method: 'POST', body: JSON.stringify(body) }),
    reserveServer: (body) => call('/v1/pools/servers/reserve', { method: 'POST', body: JSON.stringify(body) }),
  };
}
