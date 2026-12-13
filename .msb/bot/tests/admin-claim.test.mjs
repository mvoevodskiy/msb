import assert from 'node:assert/strict';
import test from 'node:test';

import { adminClaim, claimPending, reportAdmin } from '../src/telegram/admin-claim.mjs';
import { adminGuard } from '../src/telegram/auth.mjs';

const OTT = 'abcdefghijklmnopqrstuvwxyz012345';

function ctxFor(id, text, type = 'private') {
  const replies = [];
  return { replies, from: { id, is_bot: false }, chat: { type, id }, message: { text }, reply: async (t) => { replies.push(t); } };
}

function setup(extra = {}) {
  const cfg = { adminId: null };
  const env = { MSB_ADMIN_CLAIM: OTT };
  const saved = [];
  const reported = [];
  const mw = adminClaim(cfg, {
    env,
    persist: async (id) => { saved.push(id); },
    report: async (id) => { reported.push(id); },
    log: { info() {}, error() {} },
    ...extra,
  });
  const guard = adminGuard(() => cfg.adminId, { claimPending: () => claimPending(cfg, env) });
  async function run(ctx) {
    let passed = false;
    await mw(ctx, () => guard(ctx, async () => { passed = true; }));
    return passed;
  }
  return { cfg, env, saved, reported, run };
}

test('the first /start with the one-time token makes that user the owner', async () => {
  const w = setup();
  const ctx = ctxFor(555, '/start ' + OTT);
  assert.equal(await w.run(ctx), true);
  assert.equal(w.cfg.adminId, 555);
  assert.equal(w.env.ADMIN_ID, '555');
  assert.equal(w.env.MSB_ADMIN_CLAIM, undefined);
  assert.deepEqual(w.saved, [555]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(w.reported, [555]);
  assert.match(ctx.replies[0], /владелец/);
});

test('reusing the link does not change the owner', async () => {
  const w = setup();
  await w.run(ctxFor(555, '/start ' + OTT));
  const other = ctxFor(666, '/start ' + OTT);
  assert.equal(await w.run(other), false);
  assert.equal(w.cfg.adminId, 555);
  assert.deepEqual(w.saved, [555]);
});

test('a wrong token, a group chat or a plain message never claims the bot', async () => {
  const w = setup();
  assert.equal(await w.run(ctxFor(1, '/start zyxwvutsrqponmlkjihgfedcba543210')), false);
  assert.equal(await w.run(ctxFor(2, '/start ' + OTT, 'group')), false);
  const plain = ctxFor(3, 'привет');
  assert.equal(await w.run(plain), false);
  assert.match(plain.replies[0], /одноразовой ссылке/);
  assert.equal(w.cfg.adminId, null);
  assert.deepEqual(w.saved, []);
});

test('without a claim token the bot keeps refusing until ADMIN_ID is set', async () => {
  const w = setup();
  delete w.env.MSB_ADMIN_CLAIM;
  const ctx = ctxFor(1, '/start ' + OTT);
  assert.equal(await w.run(ctx), false);
  assert.match(ctx.replies[0], /ADMIN_ID не задан/);
});

test('an existing owner is never replaced by the link', async () => {
  const w = setup();
  w.cfg.adminId = 42;
  assert.equal(await w.run(ctxFor(7, '/start ' + OTT)), false);
  assert.equal(w.cfg.adminId, 42);
  assert.deepEqual(w.saved, []);
});

test('a failed save keeps the link usable', async () => {
  let fail = true;
  const w = setup({ persist: async () => { if (fail) throw new Error('disk'); } });
  const ctx = ctxFor(9, '/start ' + OTT);
  assert.equal(await w.run(ctx), false);
  assert.equal(w.cfg.adminId, null);
  assert.match(ctx.replies[0], /Не удалось/);
  fail = false;
  assert.equal(await w.run(ctxFor(9, '/start ' + OTT)), true);
  assert.equal(w.cfg.adminId, 9);
});

test('the owner is reported to the Portal with the installation token', async () => {
  const calls = [];
  const env = { MSB_UPDATES_URL: 'https://portal.example/', MSB_UPDATES_TOKEN: 'inst-token' };
  const result = await reportAdmin(555, env, async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200 }; });
  assert.equal(result.ok, true);
  assert.equal(calls[0].url, 'https://portal.example/v1/service/admin');
  assert.equal(calls[0].init.headers.authorization, 'Bearer inst-token');
  assert.deepEqual(JSON.parse(calls[0].init.body), { admin_tg_user_id: 555 });
  assert.equal((await reportAdmin(1, {}, async () => { throw new Error('no'); })).skipped, true);
});
