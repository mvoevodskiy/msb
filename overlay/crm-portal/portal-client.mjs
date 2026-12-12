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
    grant: (body) => call('/v1/jobs/grants', { method: 'POST', body: JSON.stringify(body) }),
    syncPayment: (body) => call('/v1/payments/tbank/sync', { method: 'POST', body: JSON.stringify(body) }),
    refund: (body) => call('/v1/payments/tbank/refund', { method: 'POST', body: JSON.stringify(body) }),
    unbind: (body) => call('/v1/payments/tbank/unbind', { method: 'POST', body: JSON.stringify(body) }),
  };
}
