import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { seatAccount, buildSeatScript } from '../src/ssh/seat.mjs';
import { buildBotInstallScript, buildApplyBotTokenScript, buildSetAdminScript } from '../src/ssh/bot-install.mjs';
import { buildUpdatesUrlScript } from '../src/ssh/updates-url.mjs';
import { createClientStore } from '../src/store/clients.mjs';

test('a shared seat gets its own user and does not reuse the host record', async () => {
  const first = seatAccount('srv_aabbccdd');
  const second = seatAccount('srv_eeff0011');
  assert.notEqual(first.user, second.user);
  assert.equal(first.home, `/home/${first.user}`);
  assert.equal(first.user.startsWith('s'), true);
  for (const name of ['root', 'msb-admin', 'client']) {
    assert.notEqual(first.user, name);
    assert.throws(() => buildSeatScript({ user: name, memoryMb: 4096, diskGb: 80 }), /bad seat/);
  }
  const script = buildSeatScript({ user: first.user, memoryMb: 4096, diskGb: 80 });
  assert.match(script, new RegExp(`SEAT='${first.user}'`));
  assert.match(script, /useradd --create-home --shell \/bin\/bash "\$SEAT"/);
  assert.match(script, /MemoryMax=4096M/);
  assert.match(script, /'80' '4096'/);
  assert.match(script, /MSB_SEAT_READY/);
  assert.doesNotMatch(script, /useradd[^\n]* root/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msb-seat-'));
  const clients = createClientStore(dir);
  const one = await clients.createInstallation({
    owner_tg_user_id: 7,
    origin: 'setup',
    host: '10.0.0.8',
    shared: true,
  });
  const two = await clients.createInstallation({
    owner_tg_user_id: 7,
    origin: 'setup',
    host: '10.0.0.8',
    shared: true,
  });
  assert.notEqual(one.id, two.id);
  assert.equal(one.seat_user, seatAccount(one.id).user);
  assert.notEqual(one.seat_user, two.seat_user);
  const alone = await clients.createInstallation({
    owner_tg_user_id: 8,
    origin: 'setup',
    host: '10.0.0.9',
  });
  assert.equal(alone.seat_user, null);
});

test('a seat install lands in its home and does not start the client unit', () => {
  const user = 'ssrvabc';
  const script = buildBotInstallScript(7, { seatUser: user });
  assert.match(script, new RegExp(`CLIENT_USER='${user}'`));
  assert.match(script, /\/home\/ssrvabc\/\.msb/);
  assert.match(script, /--skip-start/);
  assert.match(script, /msb-seat@ssrvabc/);
  assert.doesNotMatch(script, /systemctl enable msb-bot@default/);
  const url = buildUpdatesUrlScript('https://updates.example/hub', 7, 'tok', user);
  assert.match(url, /\/home\/ssrvabc\/\.msb\/\.env/);
  assert.doesNotMatch(url, /\/home\/client/);
  const token = buildApplyBotTokenScript(user);
  assert.match(token, /\/home\/ssrvabc\/\.msb\/bots\/default\/\.env/);
  assert.match(token, /systemctl restart msb-seat@ssrvabc/);
  const admin = buildSetAdminScript(7, user);
  assert.match(admin, /systemctl restart msb-seat@ssrvabc/);
  const wipe = buildBotInstallScript(7, { mode: 'wipe', seatUser: user });
  assert.match(wipe, /rm -rf \/home\/ssrvabc\/\.msb\/bots/);
  assert.doesNotMatch(wipe, /systemctl stop "msb-bot@/);
  const plain = buildBotInstallScript(1857089);
  assert.match(plain, /systemctl enable msb-bot@default/);
  assert.match(plain, /\/home\/client\/\.msb\/bots/);
  assert.doesNotMatch(plain, /CLIENT_USER/);
});
