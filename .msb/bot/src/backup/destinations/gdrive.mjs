/**
 * Своё облако: Google Drive. Пользователь присылает client id, secret и refresh token.
 * Папка MSB-backups и вложенная папка набора создаются отдельно.
 * Проверка: [backup-dialog](../../../tests/backup-dialog.test.mjs).
 */
import { openAsBlob } from 'node:fs';
import { writeHttpBody } from '../body.mjs';
import { assertKind, KIND_TITLE } from '../kinds.mjs';
import { assertStamp } from '../snapshot.mjs';
import { updateConfig } from '../store.mjs';
import { assertExternalBackup } from '../../providers/update/limits.mjs';

const FOLDER = 'application/vnd.google-apps.folder';

export function parseGdrive(text) {
  const lines = String(text || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines.length !== 3 || lines.some(line => /\s/.test(line))) {
    throw new Error('Пришли три строки: client id, client secret, refresh token.');
  }
  return { clientId: lines[0], clientSecret: lines[1], refreshToken: lines[2] };
}

async function accessToken(creds, fetchImpl) {
  const body = new URLSearchParams({
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
    refresh_token: creds.refreshToken,
    grant_type: 'refresh_token',
  });
  const response = await fetchImpl('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  if (!response.ok) throw new Error('Google Drive не принял доступ');
  const json = await response.json();
  if (!json.access_token) throw new Error('Google Drive не принял доступ');
  return json.access_token;
}

async function api(fetchImpl, token, url, options = {}) {
  const response = await fetchImpl(url, {
    ...options,
    headers: { Authorization: `Bearer ${token}`, ...(options.headers || {}) },
  });
  if (!response.ok) throw new Error('Google Drive отклонил запрос');
  return response;
}

async function findFolder(fetchImpl, token, name, parent) {
  const query = [`name = '${name.replace(/'/g, "\\'")}'`, `mimeType = '${FOLDER}'`, 'trashed = false'];
  if (parent) query.push(`'${parent}' in parents`);
  const found = await api(fetchImpl, token, `https://www.googleapis.com/drive/v3/files?${new URLSearchParams({
    q: query.join(' and '), fields: 'files(id)', pageSize: '1',
  })}`);
  return (await found.json()).files?.[0]?.id || null;
}

async function ensureFolder(fetchImpl, token, name, parent) {
  const existing = await findFolder(fetchImpl, token, name, parent);
  if (existing) return existing;
  const created = await api(fetchImpl, token, 'https://www.googleapis.com/drive/v3/files', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, mimeType: FOLDER, ...(parent ? { parents: [parent] } : {}) }),
  });
  const createdId = (await created.json()).id;
  if (!createdId) throw new Error('Google Drive не создал папку');
  return createdId;
}

export async function saveGdrive(text, { env, fetch: fetchImpl = globalThis.fetch }) {
  const creds = parseGdrive(text);
  await accessToken(creds, fetchImpl);
  await updateConfig(env, cfg => ({ ...cfg, destination: 'gdrive', gdrive: creds }));
}

export async function forgetGdrive({ env }) {
  await updateConfig(env, cfg => ({
    ...cfg,
    destination: cfg.destination === 'gdrive' ? 'local' : cfg.destination,
    gdrive: {},
  }));
}

export async function uploadGdrive({ creds, kind, stamp, file, fetch: fetchImpl = globalThis.fetch }) {
  const token = await accessToken(creds, fetchImpl);
  const root = await ensureFolder(fetchImpl, token, 'MSB-backups');
  const folder = await ensureFolder(fetchImpl, token, kind, root);
  const start = await fetchImpl('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': 'application/gzip',
    },
    body: JSON.stringify({ name: `${stamp}.tar.gz`, parents: [folder] }),
  });
  if (!start.ok) throw new Error('Google Drive не начал загрузку');
  const location = start.headers?.get?.('location');
  if (!location) throw new Error('Google Drive не начал загрузку');
  const put = await fetchImpl(location, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/gzip' },
    body: await openAsBlob(file),
  });
  if (!put.ok) throw new Error('Не удалось отправить копию на Google Drive');
  return `MSB-backups/${kind}/${stamp}.tar.gz`;
}

const ARCHIVE_NAME = /^(\d{4}-\d{2}-\d{2}T\d{6}Z)\.tar\.gz$/;

async function kindFolder(creds, kind, fetchImpl) {
  assertKind(kind);
  const token = await accessToken(creds, fetchImpl);
  const root = await findFolder(fetchImpl, token, 'MSB-backups');
  const folder = root ? await findFolder(fetchImpl, token, kind, root) : null;
  if (folder && !/^[A-Za-z0-9_-]+$/.test(folder)) throw new Error('Google Drive отклонил запрос');
  return { token, folder };
}

export async function listGdriveCopies({ creds, kind, fetch: fetchImpl = globalThis.fetch }) {
  const { token, folder } = await kindFolder(creds, kind, fetchImpl);
  if (!folder) return [];
  const listed = await api(fetchImpl, token, `https://www.googleapis.com/drive/v3/files?${new URLSearchParams({
    q: `'${folder}' in parents and mimeType != '${FOLDER}' and trashed = false`,
    fields: 'files(name)',
    pageSize: '100',
  })}`);
  return (await listed.json()).files?.flatMap(item => {
    const stamp = item?.name?.match(ARCHIVE_NAME)?.[1];
    return stamp ? [{ storage: 'gdrive', kind, stamp }] : [];
  }) || [];
}

export async function deleteGdriveCopy({ creds, kind, stamp, fetch: fetchImpl = globalThis.fetch }) {
  assertStamp(stamp);
  const { token, folder } = await kindFolder(creds, kind, fetchImpl);
  if (!token || !folder) return false;
  const found = await api(fetchImpl, token, `https://www.googleapis.com/drive/v3/files?${new URLSearchParams({
    q: `name = '${stamp}.tar.gz' and '${folder}' in parents and mimeType != '${FOLDER}' and trashed = false`,
    fields: 'files(id,name,mimeType)',
    pageSize: '1',
  })}`);
  const file = (await found.json()).files?.[0];
  if (!file?.id || !file.mimeType || file.mimeType === FOLDER || file.name !== `${stamp}.tar.gz` || !/^[A-Za-z0-9_-]+$/.test(file.id)) return false;
  await api(fetchImpl, token, `https://www.googleapis.com/drive/v3/files/${file.id}`, { method: 'DELETE' });
  return true;
}

export async function downloadGdrive({ creds, kind, stamp, file, fetch: fetchImpl = globalThis.fetch }) {
  assertStamp(stamp);
  const { token, folder } = await kindFolder(creds, kind, fetchImpl);
  if (!folder) throw new Error('Этой копии на Google Drive нет');
  const found = await api(fetchImpl, token, `https://www.googleapis.com/drive/v3/files?${new URLSearchParams({
    q: `name = '${stamp}.tar.gz' and '${folder}' in parents and mimeType != '${FOLDER}' and trashed = false`,
    fields: 'files(id)',
    pageSize: '1',
  })}`);
  const id = (await found.json()).files?.[0]?.id;
  if (!id || !/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('Этой копии на Google Drive нет');
  await writeHttpBody(await fetchImpl(`https://www.googleapis.com/drive/v3/files/${id}?alt=media`, {
    headers: { Authorization: `Bearer ${token}` },
  }), file);
}

export const gdriveDestination = {
  id: 'gdrive',
  title: 'Google Drive',
  inDialog: true,
  configured(cfg) {
    return Boolean(cfg.gdrive?.clientId && cfg.gdrive?.clientSecret && cfg.gdrive?.refreshToken);
  },
  async store(snap, { env, cfg, fetch, archive }) {
    await assertExternalBackup(env, fetch);
    const remote = await uploadGdrive({
      creds: cfg.gdrive, kind: snap.kind, stamp: snap.stamp, file: archive, fetch,
    });
    return { message: `${KIND_TITLE[snap.kind]} отправлены на Google Drive (${remote})` };
  },
};
