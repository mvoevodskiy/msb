/**
 * Канал обновлений владельца open-core (не vendor creator).
 *
 * Портал: MSB_UPDATES_URL и MSB_UPDATES_TOKEN читают архив установки.
 * Без них остаётся прежняя проверка MSB_OWN_UPDATES_URL, без скачивания.
 *
 * Vendor puller/sync создателя уже отключены при наличии OPEN-CORE.md.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyExt, check } from '../providers/update/client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function portalReady(env) {
  return Boolean(String(env.MSB_UPDATES_URL || '').trim() && String(env.MSB_UPDATES_TOKEN || '').trim());
}

export async function checkOwnUpdates(env = process.env) {
  if (portalReady(env)) {
    try {
      const status = await check(env, env.HOME);
      if (!status.updates) {
        return {
          ok: true,
          status: 'closed',
          update_available: false,
          message: 'Подписка кончилась: новые файлы не отдаются.',
        };
      }
      return {
        ok: true,
        status: 'ready',
        update_available: status.update_available,
        local: status.applied_version,
        remote: status.archive_version,
        message: status.update_available
          ? `Доступна ${status.archive_version}. Стоит ${status.applied_version || 'ничего'}.`
          : `Стоит ${status.applied_version || 'та же версия'}.`,
      };
    } catch (err) {
      return { ok: false, status: 'error', update_available: false, message: err.message };
    }
  }
  const url = (env.MSB_OWN_UPDATES_URL || '').replace(/\/$/, '');
  if (!url) {
    return {
      ok: true,
      status: 'unconfigured',
      message:
        'Свой канал обновлений ещё не задан (MSB_OWN_UPDATES_URL). Vendor-обновления создателя закрытого ядра отключены.',
    };
  }
  try {
    const res = await fetch(`${url}/manifest.json`, {
      headers: env.MSB_OWN_UPDATES_TOKEN
        ? { Authorization: `Bearer ${env.MSB_OWN_UPDATES_TOKEN}` }
        : {},
      signal: AbortSignal.timeout(15000),
    });
    if (res.status === 404) {
      return { ok: true, status: 'empty', message: 'Сервис отвечает, манифеста пока нет.' };
    }
    if (!res.ok) {
      return { ok: false, status: 'http', message: `HTTP ${res.status}` };
    }
    const man = await res.json();
    const local = await localVersion();
    return {
      ok: true,
      status: 'ok',
      local,
      remote: man.version || man.tag || null,
      message: man.version
        ? `Удалённо: ${man.version}, локально: ${local}`
        : 'Манифест получен (поля version нет).',
      manifest: man,
    };
  } catch (err) {
    return { ok: false, status: 'error', message: err.message };
  }
}

export async function applyOwnUpdates(env = process.env) {
  if (!portalReady(env)) {
    return {
      ok: false,
      message:
        'Apply своего канала ещё не реализован. Когда сервис будет готов — включится здесь. Vendor apply намеренно недоступен.',
    };
  }
  try {
    const applied = await applyExt(env, env.HOME);
    return { ok: true, message: `Поставлена версия ${applied.version}.` };
  } catch (err) {
    return { ok: false, message: err.code === 'archive_refused' ? 'Подписка кончилась: новые файлы не отдаются.' : err.message };
  }
}

async function localVersion() {
  try {
    const pkg = JSON.parse(await fs.readFile(path.join(__dirname, '../../package.json'), 'utf8'));
    return pkg.version || 'open';
  } catch {
    return 'open';
  }
}
