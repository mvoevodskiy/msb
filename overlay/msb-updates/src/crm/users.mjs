/**
 * Пользователи CRM. Вход: логин и пароль. Выход: запись без секрета.
 * Первый администратор создаётся из CRM_LOGIN и CRM_PASSWORD, если пользователей ещё нет.
 * Проверка: tests/crm-users.test.mjs.
 */
import path from 'node:path';
import { createHash, timingSafeEqual } from 'node:crypto';
import { ensureDir, id, nowIso, readJson, writeJsonAtomic } from '../util.mjs';

export function normalizeLogin(value) {
  const login = String(value || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{1,31}$/.test(login)) return '';
  return login;
}

export function passwordDigest(password) {
  return createHash('sha256').update(String(password)).digest('hex');
}

export function passwordMatchesDigest(password, digest) {
  const actual = createHash('sha256').update(String(password)).digest();
  const stored = Buffer.from(String(digest || ''), 'hex');
  if (stored.length !== actual.length) return false;
  return timingSafeEqual(actual, stored);
}

function publicUser(user) {
  if (!user) return null;
  return { id: user.id, login: user.login, name: user.name || user.login, role: user.role };
}

export function createCrmUsers(dataDir) {
  const dir = path.join(dataDir, 'crm-users');

  async function init() {
    await ensureDir(dir);
  }

  async function readAll() {
    await init();
    const { readdir } = await import('node:fs/promises');
    const names = await readdir(dir);
    const all = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const rec = await readJson(path.join(dir, name), null);
      if (rec?.id && rec.login && rec.password_digest) all.push(rec);
    }
    all.sort((a, b) => a.login.localeCompare(b.login));
    return all;
  }

  async function create({ login, password, name, role = 'member' }) {
    const normalized = normalizeLogin(login);
    const secret = String(password || '');
    if (!normalized) throw Object.assign(new Error('bad_login'), { code: 'bad_login' });
    if (secret.length < 8) throw Object.assign(new Error('short_password'), { code: 'short_password' });
    if (role !== 'admin' && role !== 'member') throw Object.assign(new Error('bad_role'), { code: 'bad_role' });
    const all = await readAll();
    if (all.some((item) => item.login === normalized)) {
      throw Object.assign(new Error('login_taken'), { code: 'login_taken' });
    }
    const user = {
      id: id('crmu'),
      login: normalized,
      name: String(name || normalized).trim().slice(0, 80) || normalized,
      role,
      password_digest: passwordDigest(secret),
      created_at: nowIso(),
    };
    await writeJsonAtomic(path.join(dir, `${user.id}.json`), user);
    return publicUser(user);
  }

  return {
    init,
    async list() {
      return (await readAll()).map(publicUser);
    },
    async get(userId) {
      return publicUser((await readAll()).find((item) => item.id === userId));
    },
    create,
    async authenticate(login, password) {
      const normalized = normalizeLogin(login);
      if (!normalized || !password) return null;
      const user = (await readAll()).find((item) => item.login === normalized);
      if (!user || !passwordMatchesDigest(password, user.password_digest)) return null;
      return publicUser(user);
    },
    async ensureAdmin({ login, password }) {
      const existing = await readAll();
      if (existing.length) return existing.map(publicUser);
      if (!normalizeLogin(login) || String(password || '').length < 8) return [];
      await create({ login, password, name: normalizeLogin(login), role: 'admin' });
      return (await readAll()).map(publicUser);
    },
  };
}
