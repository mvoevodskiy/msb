/**
 * Своё облако: Яндекс.Диск. Токен приносит пользователь, в ответах бота его нет.
 * Папки на Диске разные для каждого набора: disk:/MSB-backups/<kind>/.
 * Проверка: [backup-dialog](../../../tests/backup-dialog.test.mjs).
 */
import { openAsBlob } from 'node:fs';
import { writeHttpBody } from '../body.mjs';
import { assertKind, KIND_TITLE } from '../kinds.mjs';
import { assertStamp } from '../snapshot.mjs';
import { updateConfig } from '../store.mjs';
import { assertExternalBackup } from '../../providers/update/limits.mjs';

const API = 'https://cloud-api.yandex.net/v1/disk';

export function assertYandexToken(token) {
  const value = String(token || '').trim();
  if (!/^[A-Za-z0-9._~+/-]{20,400}$/.test(value)) {
    throw new Error('Нужен токен Яндекс.Диска одной строкой, без пробелов.');
  }
  return value;
}

async function yandex(fetchImpl, token, url, options = {}) {
  const response = await fetchImpl(url, {
    ...options,
    headers: { Authorization: `OAuth ${token}`, ...(options.headers || {}) },
  });
  if (response.status === 401 || response.status === 403) throw new Error('Яндекс.Диск не принял токен');
  return response;
}

export async function saveYandexToken(token, { env, fetch: fetchImpl = globalThis.fetch }) {
  const value = assertYandexToken(token);
  const response = await yandex(fetchImpl, value, `${API}/`);
  if (!response.ok) throw new Error('Не удалось проверить Яндекс.Диск');
  await updateConfig(env, cfg => ({ ...cfg, destination: 'yandex', yandex: { token: value } }));
}

export async function forgetYandex({ env }) {
  await updateConfig(env, cfg => ({
    ...cfg,
    destination: cfg.destination === 'yandex' ? 'local' : cfg.destination,
    yandex: {},
  }));
}

async function ensureFolder(fetchImpl, token, remotePath) {
  const url = `${API}/resources?${new URLSearchParams({ path: remotePath })}`;
  const response = await yandex(fetchImpl, token, url, { method: 'PUT' });
  if (response.status === 201 || response.status === 409) return;
  if (!response.ok) throw new Error('Не удалось подготовить папку на Яндекс.Диске');
}

export async function uploadYandex({ token, kind, stamp, file, fetch: fetchImpl = globalThis.fetch }) {
  const remote = `disk:/MSB-backups/${kind}/${stamp}.tar.gz`;
  await ensureFolder(fetchImpl, token, 'disk:/MSB-backups');
  await ensureFolder(fetchImpl, token, `disk:/MSB-backups/${kind}`);
  const meta = await yandex(fetchImpl, token, `${API}/resources/upload?${new URLSearchParams({ path: remote, overwrite: 'true' })}`);
  if (!meta.ok) throw new Error('Яндекс.Диск не выдал адрес загрузки');
  const { href } = await meta.json();
  if (!href) throw new Error('Яндекс.Диск не выдал адрес загрузки');
  const put = await fetchImpl(href, { method: 'PUT', body: await openAsBlob(file), headers: { 'Content-Type': 'application/gzip' } });
  if (!put.ok) throw new Error('Не удалось отправить копию на Яндекс.Диск');
  return remote;
}

const ARCHIVE_NAME = /^(\d{4}-\d{2}-\d{2}T\d{6}Z)\.tar\.gz$/;

export async function listYandexCopies({ token, kind, fetch: fetchImpl = globalThis.fetch }) {
  assertKind(kind);
  const folder = `disk:/MSB-backups/${kind}`;
  const response = await yandex(fetchImpl, token, `${API}/resources?${new URLSearchParams({ path: folder, limit: '100' })}`);
  if (response.status === 404) return [];
  if (!response.ok) throw new Error('Не удалось прочитать список на Яндекс.Диске');
  const body = await response.json();
  return (body._embedded?.items || []).flatMap(item => {
    if (item?.type !== 'file') return [];
    const stamp = item.name?.match(ARCHIVE_NAME)?.[1];
    return stamp ? [{ storage: 'yandex', kind, stamp }] : [];
  });
}

export async function deleteYandexCopy({ token, kind, stamp, fetch: fetchImpl = globalThis.fetch }) {
  assertKind(kind);
  assertStamp(stamp);
  const remote = `disk:/MSB-backups/${kind}/${stamp}.tar.gz`;
  const meta = await yandex(fetchImpl, token, `${API}/resources?${new URLSearchParams({ path: remote, fields: 'type' })}`);
  if (meta.status === 404) return false;
  if (!meta.ok) throw new Error('Не удалось проверить копию на Яндекс.Диске');
  if ((await meta.json()).type !== 'file') return false;
  const response = await yandex(fetchImpl, token, `${API}/resources?${new URLSearchParams({ path: remote, permanently: 'true' })}`, { method: 'DELETE' });
  if (response.status === 404) return false;
  if (!response.ok && response.status !== 202 && response.status !== 204) {
    throw new Error('Не удалось удалить лишнюю копию на Яндекс.Диске');
  }
  return true;
}

export async function downloadYandex({ token, kind, stamp, file, fetch: fetchImpl = globalThis.fetch }) {
  assertKind(kind);
  assertStamp(stamp);
  const remote = `disk:/MSB-backups/${kind}/${stamp}.tar.gz`;
  const meta = await yandex(fetchImpl, token, `${API}/resources/download?${new URLSearchParams({ path: remote })}`);
  if (meta.status === 404) throw new Error('Этой копии на Яндекс.Диске нет');
  if (!meta.ok) throw new Error('Яндекс.Диск не выдал адрес скачивания');
  const { href } = await meta.json();
  if (!href) throw new Error('Яндекс.Диск не выдал адрес скачивания');
  await writeHttpBody(await fetchImpl(href), file);
}

export const yandexDestination = {
  id: 'yandex',
  title: 'Яндекс.Диск',
  inDialog: true,
  configured(cfg) { return Boolean(cfg.yandex?.token); },
  async store(snap, { env, cfg, fetch, archive }) {
    await assertExternalBackup(env, fetch);
    const remote = await uploadYandex({
      token: cfg.yandex.token, kind: snap.kind, stamp: snap.stamp, file: archive, fetch,
    });
    return { message: `${KIND_TITLE[snap.kind]} отправлены на Яндекс.Диск (${remote})` };
  },
};
