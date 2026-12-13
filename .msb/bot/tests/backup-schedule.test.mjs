import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { deleteGdriveCopy, listGdriveCopies } from '../src/backup/destinations/gdrive.mjs';
import { deleteYandexCopy } from '../src/backup/destinations/yandex.mjs';
import { writeConfig } from '../src/backup/store.mjs';
import { backupDue, pruneRemoteCopies, runDueBackups, stampsToDrop } from '../src/backup/schedule.mjs';
import { refreshTariff } from '../src/providers/update/limits.mjs';

test('external copies stay inside the tariff window and local keep is not a cloud delete', () => {
  const stamps = [
    '2026-11-01T000000Z',
    '2026-11-02T000000Z',
    '2026-11-03T000000Z',
    '2026-11-04T000000Z',
    '2026-11-05T000000Z',
    '2026-11-06T000000Z',
  ];
  assert.deepEqual(stampsToDrop(stamps, { min: 3, max: 3 }), stamps.slice(0, 3));
  assert.deepEqual(stampsToDrop(stamps, { min: 3, max: 5 }), ['2026-11-01T000000Z']);
  assert.deepEqual(stampsToDrop(stamps.slice(0, 4), { min: 3, max: 5 }), []);
  assert.deepEqual(stampsToDrop(stamps, null), []);
  const now = new Date('2026-11-30T00:00:00Z');
  assert.equal(backupDue(null, 5, now), true);
  assert.equal(backupDue('2026-11-28T000000Z', 5, now), false);
  assert.equal(backupDue('2026-11-20T000000Z', 5, now), true);
  assert.equal(backupDue('2026-11-29T000000Z', 1, now), true);
});

test('only our old cloud archives are deleted, down to the portal number', async () => {
  const deleted = [];
  const fetchImpl = async (url, options = {}) => {
    const href = String(url);
    if (href.includes('/v1/service/delivery')) {
      return { ok: true, status: 200, json: async () => ({ limits: { backups: { min: 3, max: 3, every_days: 5 } } }) };
    }
    if (new URL(href).searchParams.get('fields') === 'type') {
      return { ok: true, status: 200, json: async () => ({ type: 'file' }) };
    }
    if (options.method === 'DELETE') {
      deleted.push(href);
      return { ok: true, status: 204, json: async () => ({}) };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        _embedded: {
          items: [
            { type: 'file', name: '2026-11-01T000000Z.tar.gz' },
            { type: 'file', name: '2026-11-02T000000Z.tar.gz' },
            { type: 'file', name: '2026-11-03T000000Z.tar.gz' },
            { type: 'file', name: '2026-11-04T000000Z.tar.gz' },
            { type: 'dir', name: '2026-10-31T000000Z.tar.gz' },
            { type: 'file', name: 'notes.txt' },
          ],
        },
      }),
    };
  };
  const dropped = await pruneRemoteCopies({
    storage: 'yandex',
    kind: 'projects',
    cfg: { yandex: { token: 'yandex-token-value-123456' } },
    fetch: fetchImpl,
    limits: { backups: { min: 3, max: 3, every_days: 5 } },
  });
  assert.deepEqual(dropped, ['2026-11-01T000000Z']);
  assert.equal(deleted.length, 1);
  assert.match(deleted[0], /MSB-backups%2Fprojects%2F2026-11-01T000000Z\.tar\.gz/);
  assert.equal(deleted.some((href) => href.includes('notes')), false);
  assert.deepEqual(await pruneRemoteCopies({
    storage: 'local',
    kind: 'projects',
    cfg: {},
    fetch: fetchImpl,
    limits: { backups: { min: 3, max: 3 } },
  }), []);
});

test('a connected cloud runs a copy when the portal interval has passed', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'msb-backup-due-'));
  const env = {
    HOME: home,
    MSB_BOT_ID: 'default',
    MSB_RUNTIME_PROFILE: 'msb',
    MSB_UPDATES_URL: 'https://portal.example',
    MSB_UPDATES_TOKEN: 'tok',
  };
  await writeConfig(env, {
    version: 1,
    destination: 'yandex',
    keep: 14,
    yandex: { token: 'yandex-token-value-123456' },
    gdrive: {},
  });
  const ran = [];
  const fetchImpl = async () => ({ ok: true, status: 404, json: async () => ({}) });
  await refreshTariff(env, async () => ({
    ok: true,
    json: async () => ({ limits: { backups: { min: 3, max: 3, every_days: 5 } } }),
  }), new Date('2026-11-29T00:00:00Z'));
  const due = await runDueBackups({
    env,
    fetch: fetchImpl,
    now: new Date('2026-11-30T00:00:00Z'),
    run: async ({ kind }) => { ran.push(kind); },
  });
  assert.deepEqual(due.ran, ['projects', 'workspace', 'bot']);
  const quietHome = await fs.mkdtemp(path.join(os.tmpdir(), 'msb-backup-quiet-'));
  const quiet = { ...env, HOME: quietHome, MSB_UPDATES_URL: '', MSB_UPDATES_TOKEN: '' };
  assert.deepEqual((await runDueBackups({ env: quiet, fetch: async () => { throw new Error('called'); }, run: async () => { throw new Error('ran'); } })).ran, []);
});

test('cloud removal skips a directory found under an archive name', async () => {
  const stamp = '2026-11-01T000000Z';
  const next = '2026-11-02T000000Z';
  const kind = 'projects';
  const folder = 'application/vnd.google-apps.folder';
  const deleted = [];
  const fetch = async (url, options = {}) => {
    const { pathname, searchParams } = new URL(url);
    if (options.method === 'DELETE') {
      deleted.push(pathname);
      return new Response(null, { status: 204 });
    }
    if (pathname === '/token') return Response.json({ access_token: 'fixture' });
    if (pathname.endsWith('/resources')) return Response.json({ type: 'dir' });
    const q = searchParams.get('q');
    if (q.includes("name = 'MSB-backups'")) return Response.json({ files: [{ id: 'root' }] });
    if (q.includes("name = 'projects'")) return Response.json({ files: [{ id: 'projects' }] });
    let rows = [
      { id: 'dir', name: stamp + '.tar.gz', mimeType: folder },
      { id: 'archive', name: next + '.tar.gz', mimeType: 'application/gzip' },
    ];
    if (q.includes("mimeType != '" + folder + "'")) rows = rows.filter(row => row.mimeType !== folder);
    if (q.includes('name =')) rows = rows.filter(row => q.includes("name = '" + row.name + "'"));
    return Response.json({ files: rows });
  };
  const creds = { clientId: 'id', clientSecret: 'secret', refreshToken: 'fixture' };
  assert.deepEqual(await listGdriveCopies({ creds, kind, fetch }), [{ storage: 'gdrive', kind, stamp: next }]);
  assert.equal(await deleteGdriveCopy({ creds, kind, stamp, fetch }), false);
  assert.equal(await deleteYandexCopy({ token: 'fixture', kind, stamp, fetch }), false);
  assert.equal(await deleteGdriveCopy({ creds, kind, stamp: next, fetch }), true);
  assert.deepEqual(deleted, ['/drive/v3/files/archive']);
});
