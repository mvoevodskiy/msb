// Кому открыт SSH с интернета. Адрес Портала остаётся.
// Адрес клиента — навсегда или до срока. root и msb-admin сюда не входят.
// Проверка: tests/ssh-allow.test.mjs.

import fsp from 'node:fs/promises';
import path from 'node:path';
import { isValidIpv4 } from './local-ssh.mjs';
import { msbRoot } from './paths.mjs';

export const SSH_TEMP_HOURS = 24;

export function sshTempHours(env = process.env) {
  const hours = Number(env.MSB_SSH_TEMP_HOURS || SSH_TEMP_HOURS);
  return Number.isFinite(hours) && hours > 0 ? hours : SSH_TEMP_HOURS;
}

export function portalSshIps(env = process.env) {
  return String(env.MSB_SSH_PORTAL_IPS || '')
    .split(/[,\s]+/)
    .map((item) => item.trim())
    .filter((item) => isValidIpv4(item) && item !== '0.0.0.0');
}

export function activeSshIps({ portalIps = [], grants = [], now = new Date() } = {}) {
  const out = [];
  const seen = new Set();
  const add = (ip) => {
    if (!isValidIpv4(ip) || ip === '0.0.0.0' || seen.has(ip)) return;
    seen.add(ip);
    out.push(ip);
  };
  for (const ip of portalIps) add(ip);
  const current = now instanceof Date ? now.getTime() : new Date(now).getTime();
  for (const grant of grants) {
    if (grant?.mode === 'until') {
      const until = new Date(grant.until).getTime();
      if (!Number.isFinite(until) || until <= current) continue;
    }
    add(grant?.ip);
  }
  return out;
}

export function grantsPath(home, env = process.env) {
  return path.join(msbRoot(home, env), 'ssh-grants.json');
}

export async function readSshGrants(home, env = process.env) {
  try {
    const data = JSON.parse(await fsp.readFile(grantsPath(home, env), 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }
}

export async function writeSshGrants(grants, home, env = process.env) {
  const file = grantsPath(home, env);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, `${JSON.stringify(grants, null, 2)}\n`, { mode: 0o600 });
  await fsp.rename(tmp, file);
}

export async function grantSshIp({
  ip,
  mode,
  home,
  env = process.env,
  now = new Date(),
  execFile,
}) {
  if (!isValidIpv4(ip) || ip === '0.0.0.0') {
    throw Object.assign(new Error('bad_ip'), { code: 'bad_ip' });
  }
  if (mode !== 'forever' && mode !== 'until') {
    throw Object.assign(new Error('bad_mode'), { code: 'bad_mode' });
  }
  const grants = await readSshGrants(home, env);
  const until = mode === 'until'
    ? new Date(now.getTime() + sshTempHours(env) * 60 * 60 * 1000).toISOString()
    : null;
  const next = grants.filter((item) => item.ip !== ip);
  next.push({ ip, mode, until });
  await writeSshGrants(next, home, env);
  const portal = portalSshIps(env);
  const active = activeSshIps({ portalIps: portal, grants: next, now });
  const expired = next.filter((item) => item.mode === 'until' && !active.includes(item.ip)).map((item) => item.ip);
  if (execFile) {
    for (const allow of active) {
      await execFile('sudo', ['-n', '/usr/local/bin/allow-my-ssh.sh', allow]);
    }
    for (const drop of expired) {
      if (portal.includes(drop)) continue;
      await execFile('sudo', ['-n', '/usr/local/bin/remove-my-ssh.sh', drop]);
    }
  }
  return { active, until };
}

const pending = new Map();

export function setPendingSshGrant(userId, state) {
  pending.set(userId, { ...state, at: Date.now() });
}

export function getPendingSshGrant(userId, { chatId } = {}) {
  const row = pending.get(userId);
  if (!row || (chatId !== undefined && Number(row.chatId) !== Number(chatId))) return null;
  if (Date.now() - row.at > 10 * 60 * 1000) {
    pending.delete(userId);
    return null;
  }
  return row;
}

export function clearPendingSshGrant(userId, { chatId } = {}) {
  const row = pending.get(userId);
  if (chatId !== undefined && Number(row?.chatId) !== Number(chatId)) return false;
  pending.delete(userId);
  return true;
}
