// Просрочка оплаты (решение В5, docs/crm-clients-installations-scenarios.md §5.5, S21a).
// period_end прошёл → статус expired («Срок истёк») и оповещение владельцу со ссылкой на установку в CRM.
// Через 48 ч без оплаты наш сервер (ВМ NetAngels на нашей площадке или из пула) выключается stop, НЕ удаляется:
// статус server_off («Сервер выключен»), второе оповещение. Сервер клиента — только статус.
// Оплата получена (срок снова в будущем) → сервер, выключенный за просрочку, включается start, статус ready/прежний.
// Ручное выключение (server_off_by = manual) снимается только ручным включением.
// Архивные установки пропускаются. Сбой хостера — состояние не меняется, повтор на следующем проходе.
// Проверка: tests/expiry.test.mjs.

import { getNetangelsServer, startNetangelsServer, stopNetangelsServer } from '../hoster/netangels.mjs';
import { isOurServer, SERVER_GONE } from '../installer/archive.mjs';

export const EXPIRED = 'expired';
export const SERVER_OFF = 'server_off';
export const OFF_AFTER_MS = 48 * 3600 * 1000;
const FINAL = new Set(['deleted', SERVER_GONE, 'refunded', 'closed', 'revoked']);

export function crmInstallationUrl(installationId, base = process.env.CRM_PUBLIC_URL || 'https://crm.aide.win') {
  return String(base).replace(/\/+$/, '') + '/?page=portal&installation=' + encodeURIComponent(installationId);
}

const isStopped = (state) => /^stopped$/i.test(String(state || ''));

// Хостер нашей ВМ. Возвращает { state } или бросает ошибку со status.
export function createNetangelsPower({ poolPlatform, hoster = { get: getNetangelsServer, stop: stopNetangelsServer, start: startNetangelsServer } }) {
  async function creds(rec) {
    const account = poolPlatform ? await poolPlatform() : null;
    if (!account?.token) throw Object.assign(new Error('no_platform_token'), { code: 'no_platform_token' });
    if (account.provider && account.provider !== 'netangels') throw Object.assign(new Error('unsupported_hoster'), { code: 'unsupported_hoster' });
    return { token: account.token, serverId: rec.provider_server_id };
  }
  return {
    async state(rec) { return String((await hoster.get(await creds(rec)))?.status || ''); },
    async stop(rec) { await hoster.stop(await creds(rec)); },
    async start(rec) { await hoster.start(await creds(rec)); },
  };
}

async function markGone(clients, rec) {
  await clients.updateInstallation(rec.id, { status: SERVER_GONE, server_state: 'missing', bot_installed: false });
}

// Выключить нашу ВМ. by: 'expiry' | 'manual'. Возвращает итог без секретов.
export async function powerOff({ rec, clients, power }) {
  if (!rec.provider_server_id) return { ok: false, error: 'no_server' };
  try {
    const state = await power.state(rec);
    if (!isStopped(state)) await power.stop(rec);
    return { ok: true, state: isStopped(state) ? state : 'Stopping' };
  } catch (err) {
    if (err?.status === 404) { await markGone(clients, rec); return { ok: false, error: SERVER_GONE }; }
    return { ok: false, error: err?.code || 'hoster_unreachable' };
  }
}

export async function powerOn({ rec, clients, power }) {
  if (!rec.provider_server_id) return { ok: false, error: 'no_server' };
  try {
    const state = await power.state(rec);
    if (isStopped(state)) await power.start(rec);
    return { ok: true, state };
  } catch (err) {
    if (err?.status === 404) { await markGone(clients, rec); return { ok: false, error: SERVER_GONE }; }
    return { ok: false, error: err?.code || 'hoster_unreachable' };
  }
}

export async function runExpiry({ jobs, clients, power, alertOwner = null, crmUrl = undefined, now = new Date() }) {
  const at = (now instanceof Date ? now : new Date(now)).getTime();
  const done = [];
  for (const row of await jobs.listSubscriptions()) {
    const rec = await clients.getInstallation(row.installation_id);
    if (!rec || rec.archived_at || FINAL.has(rec.status)) continue;
    const end = Date.parse(row.period_end);
    if (!Number.isFinite(end)) continue;
    const link = crmInstallationUrl(rec.id, crmUrl);
    if (end > at) {
      // Срок снова оплачен.
      if (rec.status === EXPIRED) {
        await clients.updateInstallation(rec.id, { status: rec.status_before_expiry || 'ready', status_before_expiry: null });
        done.push({ id: rec.id, step: 'renewed' });
      } else if (rec.status === SERVER_OFF && rec.server_off_by === 'expiry') {
        const on = isOurServer(rec) ? await powerOn({ rec, clients, power }) : { ok: true };
        if (!on.ok) { done.push({ id: rec.id, step: 'start_failed', error: on.error }); continue; }
        await clients.updateInstallation(rec.id, { status: rec.status_before_expiry || 'ready', status_before_expiry: null, server_off_by: null });
        done.push({ id: rec.id, step: 'started' });
      }
      continue;
    }
    let cur = rec;
    if (cur.expiry_notified_for !== row.period_end) {
      const ours = isOurServer(cur);
      const patch = { expiry_notified_for: row.period_end };
      // Уже выключенный вручную сервер остаётся «Сервер выключен», оповещение об истечении всё равно уходит.
      if (cur.status !== SERVER_OFF) Object.assign(patch, { status: EXPIRED, status_before_expiry: cur.status || 'ready' });
      cur = await clients.updateInstallation(cur.id, patch);
      await alertOwner?.('expired:' + cur.id + ':' + row.period_end,
        'Срок оплаты установки ' + cur.id + ' истёк (' + row.period_end + ').'
        + (ours ? ' Если оплата не придёт, через 48 ч наш сервер будет выключен (не удалён).' : ' Сервер клиента, действий с ним нет.')
        + '\n' + link);
      done.push({ id: cur.id, step: 'expired' });
    }
    if (at >= end + OFF_AFTER_MS && isOurServer(cur) && cur.status === EXPIRED) {
      const off = await powerOff({ rec: cur, clients, power });
      if (!off.ok) { done.push({ id: cur.id, step: 'stop_failed', error: off.error }); continue; }
      await clients.updateInstallation(cur.id, { status: SERVER_OFF, server_off_by: 'expiry', server_state: off.state });
      await alertOwner?.('server-off:' + cur.id + ':' + row.period_end,
        'Сервер установки ' + cur.id + ' выключен: оплата не поступила за 48 ч после конца срока. Сервер не удалён, после оплаты включится сам.\n' + link);
      done.push({ id: cur.id, step: 'stopped' });
    }
  }
  return done;
}

// Ручные действия админа из CRM.
export async function manualPower({ action, installationId, clients, jobs, power }) {
  const fail = (code) => Object.assign(new Error(code), { code });
  const rec = await clients.getInstallation(String(installationId || ''));
  if (!rec) throw fail('not_found');
  if (rec.archived_at) throw fail('archived_readonly');
  if (!isOurServer(rec)) throw fail('not_our_server');
  if (!rec.provider_server_id) throw fail('no_server');
  if (FINAL.has(rec.status)) throw fail('no_server');
  if (action === 'server_stop') {
    const off = await powerOff({ rec, clients, power });
    if (!off.ok) throw fail(off.error === SERVER_GONE ? SERVER_GONE : off.error);
    const saved = await clients.updateInstallation(rec.id, {
      status: SERVER_OFF, server_off_by: 'manual', server_state: off.state,
      status_before_expiry: rec.status === SERVER_OFF ? rec.status_before_expiry : (rec.status === EXPIRED ? rec.status_before_expiry : rec.status),
    });
    return { installation: saved, power: off };
  }
  const on = await powerOn({ rec, clients, power });
  if (!on.ok) throw fail(on.error === SERVER_GONE ? SERVER_GONE : on.error);
  let next = rec.status;
  if (rec.status === SERVER_OFF || rec.status === EXPIRED) {
    const sub = jobs?.subscription ? await jobs.subscription(rec.id) : null;
    const past = sub?.period_end && Date.parse(sub.period_end) <= Date.now();
    next = past ? EXPIRED : (rec.status_before_expiry || 'ready');
  }
  const saved = await clients.updateInstallation(rec.id, { status: next, server_off_by: null, status_before_expiry: next === EXPIRED ? rec.status_before_expiry : null });
  return { installation: saved, power: on };
}
