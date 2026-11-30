import assert from 'node:assert/strict';
import test from 'node:test';
import { loadConfig } from '../src/config.mjs';
import { tbankHost } from '../src/payments/tbank.mjs';

test('the sandbox pair stays active while a live terminal is only stored', () => {
  const cfg = loadConfig({
    TBANK_TERMINAL_ID: 'live-terminal',
    TBANK_PASSWORD: 'live-secret',
    TBANK_SANDBOX_TERMINAL_ID: 'demoDEMO',
    TBANK_SANDBOX_PASSWORD: 'demo-secret',
  });
  assert.equal(cfg.tbank.sandbox, true);
  assert.equal(cfg.tbank.terminalId, 'demoDEMO');
  assert.equal(cfg.tbank.password, 'demo-secret');
  assert.equal(tbankHost(cfg.tbank.terminalId, cfg.tbank.sandbox).includes('rest-api-test'), true);
  const demoOnly = loadConfig({ TBANK_TERMINAL_ID: 'boxDEMO', TBANK_PASSWORD: 'box-secret' });
  assert.equal(demoOnly.tbank.terminalId, 'boxDEMO');
  assert.equal(demoOnly.tbank.sandbox, true);
  const armed = loadConfig({
    TBANK_SANDBOX: 'false',
    TBANK_TERMINAL_ID: 'live-terminal',
    TBANK_PASSWORD: 'live-secret',
  });
  assert.equal(armed.tbank.sandbox, false);
  assert.equal(tbankHost(armed.tbank.terminalId, armed.tbank.sandbox).includes('securepay.tinkoff.ru'), true);
});
