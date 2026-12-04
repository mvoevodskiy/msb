import { test } from 'node:test';
import assert from 'node:assert/strict';
import { httpHealth } from '../../src/collector/sources/http.ts';

test('httpHealth: ожидаемый статус → active', async () => {
  const fetchFn = async () => new Response('ok', { status: 200 });
  const h = await httpHealth({ url: 'https://example.com/', expectStatus: 200, timeoutMs: 1000, fetchFn: fetchFn as typeof fetch });
  assert.equal(h.state, 'active');
  assert.equal(h.loaded, true);
  assert.equal(h.memMb, null);
});

test('httpHealth: другой статус → failed', async () => {
  const fetchFn = async () => new Response('no', { status: 503 });
  const h = await httpHealth({ url: 'https://example.com/healthz', expectStatus: 200, timeoutMs: 1000, fetchFn: fetchFn as typeof fetch });
  assert.equal(h.state, 'failed');
  assert.match(h.detail, /503/);
});

test('httpHealth: сеть → failed', async () => {
  const fetchFn = async () => {
    throw new Error('ECONNREFUSED');
  };
  const h = await httpHealth({ url: 'http://127.0.0.1:9/', expectStatus: 200, timeoutMs: 500, fetchFn: fetchFn as typeof fetch });
  assert.equal(h.state, 'failed');
  assert.match(h.detail, /ECONNREFUSED/);
});
