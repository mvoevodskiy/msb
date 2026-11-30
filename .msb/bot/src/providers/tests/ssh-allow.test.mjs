import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { activeSshIps, grantSshIp } from '../ssh-allow.mjs';

test('the portal address stays and a temporary address drops when its time is over', () => {
  const now = new Date('2026-12-01T00:00:00Z');
  const grants = [
    { ip: '203.0.113.8', mode: 'forever', until: null },
    { ip: '203.0.113.9', mode: 'until', until: '2026-12-01T12:00:00Z' },
    { ip: '198.51.100.7', mode: 'until', until: '2026-11-30T00:00:00Z' },
  ];
  const open = activeSshIps({ portalIps: ['192.0.2.10'], grants, now });
  assert.deepEqual(open, ['192.0.2.10', '203.0.113.8', '203.0.113.9']);
  const later = activeSshIps({
    portalIps: ['192.0.2.10'],
    grants,
    now: new Date('2026-12-02T00:00:00Z'),
  });
  assert.deepEqual(later, ['192.0.2.10', '203.0.113.8']);
  assert.equal(later.includes('0.0.0.0'), false);
});

test('a grant opens only that address and keeps the portal address', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'msb-ssh-'));
  const calls = [];
  const env = { HOME: home, MSB_BOT_ID: 'default', MSB_SSH_PORTAL_IPS: '192.0.2.10', MSB_SSH_TEMP_HOURS: '24' };
  const saved = await grantSshIp({
    ip: '203.0.113.8',
    mode: 'until',
    home,
    env,
    now: new Date('2026-12-01T00:00:00Z'),
    execFile: async (...args) => { calls.push(args); },
  });
  assert.equal(saved.until, '2026-12-02T00:00:00.000Z');
  assert.deepEqual(calls.map((item) => item[1][2]), ['192.0.2.10', '203.0.113.8']);
  assert.equal(calls.some((item) => item[1][2] === 'remove-my-ssh.sh'), false);
  await assert.rejects(() => grantSshIp({
    ip: '0.0.0.0', mode: 'forever', home, env, execFile: async () => {},
  }), /bad_ip/);
});
