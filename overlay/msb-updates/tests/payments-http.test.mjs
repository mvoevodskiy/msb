import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createServer } from '../src/api/server.mjs';
import { loadConfig } from '../src/config.mjs';
import { createTbank } from '../src/payments/tbank.mjs';

async function paymentPortal(t, ctx) {
  const server = createServer({ ...ctx, auth: { resolveBearer: async () => null } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  return async (action, body) => {
    const response = await fetch(`${base}/v1/payments/tbank/${action}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ctx.config.portalServiceToken}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
}

test('checkout Init overrides the terminal callback only for an explicit public portal URL', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'msb-callback-'));
  t.after(() => rm(root, { recursive: true }));
  const cases = [
    [{}, undefined],
    [{ PUBLIC_BASE_URL: '   ', UPDATES_BASE_URL: 'https://updates.example.test' }, undefined],
    [{ PUBLIC_BASE_URL: 'https://portal.example.test/' }, 'https://portal.example.test/v1/payments/tbank/notify'],
  ];
  for (const [env, expected] of cases) {
    const config = loadConfig({ MSB_UPDATES_DATA: root, PORTAL_SERVICE_TOKEN: 'fixture', ...env });
    let sent;
    const tbank = createTbank({
      terminalId: 'terminalDEMO', password: 'fixture',
      fetchImpl: async (_url, options) => {
        sent = JSON.parse(options.body);
        return Response.json({ Success: true, PaymentURL: 'https://pay.example.test/order', PaymentId: '77', Status: 'NEW' });
      },
    });
    const post = await paymentPortal(t, { config, tbank });
    await post('init', { installation_id: 'site_order', tariff_id: 'full' });
    assert.equal(sent.NotificationURL, expected);
  }
});
