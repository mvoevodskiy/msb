// Хранилище авторизаций агентов (cursor, grok, codex, claude) на стороне Портала.
// Один вход владельца — один каталог <data>/pools/auths/<id>/ (0700): meta.json и home/ с файлами
// учётных данных по путям от HOME (0600). Состояния: available → assigned (установка, сервер) →
// снова available после возврата с сервера; dirty — вернуть не удалось, копия может быть устаревшей.
// Сессии и история в хранилище не попадают: берутся только файлы из списка files агента.
// Значения файлов наружу из list/summary не выходят. Удаление переносит каталог в auths-removed/.
// Проверка: tests/agent-auth.test.mjs.

import fsp from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { id, nowIso, readJson, writeJsonAtomic } from '../util.mjs';

/**
 * Файлы учётных данных и каталоги сессий по путям от HOME пользователя установки.
 * merge — из файла берутся только эти ключи (остальное — локальные настройки сервера).
 * Пути взяты из адаптеров бота: .msb/bot/src/providers/{cursor,grok}-auth.mjs, providers.mjs, codex.
 */
export const AGENT_AUTH = Object.freeze({
  cursor: {
    files: ['.config/cursor/auth.json', '.cursor/cli-config.json'],
    required: '.config/cursor/auth.json',
    merge: { '.cursor/cli-config.json': ['authInfo'] },
    sessions: ['.cursor/chats', '.cursor/projects'],
    login: [['agent', 'login'], ['cursor-agent', 'login']],
    // Вход на сервере (docs/agent-login-on-server.md): cursor-agent 2026.12.14, вывод снят под pty 16.12.2026.
    loginFlow: {
      command: ['cursor-agent', 'login'],
      fallback: [['agent', 'login']],
      env: { NO_OPEN_BROWSER: '1' },
      urlRe: /https:\/\/cursor\.com\/loginDeepControl\?\S+/,
      codeRe: null,
      expiresRe: null,
      needsInput: false,
      ttlMin: 10,
    },
  },
  grok: {
    files: ['.grok/auth.json'],
    required: '.grok/auth.json',
    merge: {},
    sessions: ['.grok/sessions', '.grok/history'],
    login: [['grok', 'login', '--device-auth']],
    // TODO(agent-login): grok не установлен — снять реальный вывод и уточнить urlRe/codeRe (фикстура).
    loginFlow: {
      command: ['grok', 'login', '--device-auth'],
      env: {},
      urlRe: /https:\/\/[^\s]+/,
      codeRe: /\b[A-Z0-9]{4}-[A-Z0-9]{4,6}\b/,
      expiresRe: /expires in (\d+) minutes?/i,
      needsInput: false,
      ttlMin: 10,
      unverified: true,
    },
  },
  codex: {
    files: ['.codex/auth.json'],
    required: '.codex/auth.json',
    merge: {},
    sessions: ['.codex/sessions', '.codex/archived_sessions', '.codex/history.jsonl'],
    login: [['codex', 'login', '--device-auth']],
    // Вход на сервере: codex-cli 0.114.0, вывод снят под pty 16.12.2026 (ссылка + код XXXX-XXXXX, 15 минут).
    loginFlow: {
      command: ['codex', 'login', '--device-auth'],
      env: {},
      urlRe: /https:\/\/auth\.openai\.com\/codex\/device\b\S*/,
      codeRe: /\b[A-Z0-9]{4}-[A-Z0-9]{4,5}\b/,
      expiresRe: /expires in (\d+) minutes?/i,
      needsInput: false,
      ttlMin: 15,
    },
  },
  claude: {
    files: ['.claude/.credentials.json'],
    required: '.claude/.credentials.json',
    merge: {},
    sessions: ['.claude/projects', '.claude/history.jsonl', '.claude/todos', '.claude/shell-snapshots'],
    login: [['claude']],
    // Вход на сервере: claude setup-token печатает ссылку OAuth, код со страницы вставляется обратно в stdin.
    // TODO(agent-login): claude на этом ПК не запускается — проверить urlRe и приглашение ввода на реальном выводе;
    // setup-token выдаёт долгий токен, а не .claude/.credentials.json (см. вопросы проекта).
    loginFlow: {
      command: ['claude', 'setup-token'],
      env: {},
      urlRe: /https:\/\/claude\.(?:ai|com)\/(?:oauth\/authorize|cai\/oauth)\S*/,
      codeRe: null,
      expiresRe: null,
      needsInput: true,
      ttlMin: 10,
      unverified: true,
    },
  },
});

export const AUTH_STATES = new Set(['available', 'assigned', 'dirty']);
const MAX_FILE = 256 * 1024;

function coded(code, status = 400) {
  return Object.assign(new Error(code), { code, status });
}

export function agentOf(value) {
  const agent = String(value || '').trim().toLowerCase();
  if (!Object.hasOwn(AGENT_AUTH, agent)) throw coded('bad_agent');
  return agent;
}

/** Проверка набора файлов агента: только пути из списка, JSON, размер. Возвращает [{path, content_b64}]. */
export function cleanFiles(agent, files, { requireMain = true } = {}) {
  const spec = AGENT_AUTH[agentOf(agent)];
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(files) ? files : []) {
    const rel = String(item?.path || '');
    if (!spec.files.includes(rel)) throw coded('bad_auth_path');
    if (seen.has(rel)) continue;
    const b64 = String(item?.content_b64 || '');
    if (!/^[A-Za-z0-9+/=]*$/.test(b64)) throw coded('bad_auth_file');
    const buf = Buffer.from(b64, 'base64');
    if (!buf.length || buf.length > MAX_FILE) throw coded('bad_auth_file');
    try { JSON.parse(buf.toString('utf8')); } catch { throw coded('bad_auth_file'); }
    seen.add(rel);
    out.push({ path: rel, content_b64: buf.toString('base64') });
  }
  if (requireMain && !seen.has(spec.required)) throw coded('auth_missing_main');
  return out;
}

function mergeJson(storedText, incomingText, keys) {
  let stored = {};
  try { stored = JSON.parse(storedText || '{}') || {}; } catch { stored = {}; }
  const incoming = JSON.parse(incomingText);
  for (const key of keys) {
    if (Object.hasOwn(incoming, key)) stored[key] = incoming[key];
  }
  return JSON.stringify(stored, null, 2) + '\n';
}

export function createAgentAuthStore(dataDir) {
  const root = path.join(dataDir, 'pools', 'auths');
  const removedRoot = path.join(dataDir, 'pools', 'auths-removed');
  let tail = Promise.resolve();

  function locked(task) {
    const run = tail.then(task, task);
    tail = run.then(() => undefined, () => undefined);
    return run;
  }

  function slotDir(slotId) {
    const text = String(slotId || '');
    if (!/^auth_[A-Za-z0-9_-]{4,64}$/.test(text)) throw coded('not_found', 404);
    return path.join(root, text);
  }

  async function ensureRoot() {
    await fsp.mkdir(root, { recursive: true, mode: 0o700 });
    await fsp.chmod(root, 0o700).catch(() => {});
  }

  async function readMeta(slotId) {
    const meta = await readJson(path.join(slotDir(slotId), 'meta.json'), null);
    if (!meta?.id) throw coded('not_found', 404);
    return meta;
  }

  async function writeMeta(meta) {
    await writeJsonAtomic(path.join(slotDir(meta.id), 'meta.json'), meta);
  }

  async function allMetas() {
    let names = [];
    try { names = await fsp.readdir(root); } catch { return []; }
    const rows = [];
    for (const name of names) {
      if (!name.startsWith('auth_')) continue;
      const meta = await readJson(path.join(root, name, 'meta.json'), null);
      if (meta?.id) rows.push(meta);
    }
    return rows.sort((a, b) => String(a.added_at).localeCompare(String(b.added_at)) || a.id.localeCompare(b.id));
  }

  async function writeFiles(slotId, files) {
    const home = path.join(slotDir(slotId), 'home');
    for (const file of files) {
      const target = path.join(home, file.path);
      if (!target.startsWith(home + path.sep)) throw coded('bad_auth_path');
      await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      const tmp = target + '.' + process.pid + '.tmp';
      await fsp.writeFile(tmp, Buffer.from(file.content_b64, 'base64'), { mode: 0o600 });
      await fsp.chmod(tmp, 0o600);
      await fsp.rename(tmp, target);
    }
  }

  async function readFiles(slotId, agent) {
    const home = path.join(slotDir(slotId), 'home');
    const out = [];
    for (const rel of AGENT_AUTH[agent].files) {
      try {
        const buf = await fsp.readFile(path.join(home, rel));
        out.push({ path: rel, content_b64: buf.toString('base64') });
      } catch { /* необязательный файл */ }
    }
    return out;
  }

  function publish(meta) {
    return {
      id: meta.id, agent: meta.agent, label: meta.label || null, status: meta.status,
      installation_id: meta.installation_id || null, host: meta.host || null,
      provider_server_id: meta.provider_server_id || null,
      added_at: meta.added_at || null, assigned_at: meta.assigned_at || null,
      delivered_at: meta.delivered_at || null, returned_at: meta.returned_at || null,
      uses: Number(meta.uses || 0), error: meta.error || null,
    };
  }

  const store = {
    async add(input) {
      const agent = agentOf(input?.agent);
      const files = cleanFiles(agent, input?.files);
      const label = String(input?.label || '').trim().slice(0, 120) || null;
      return locked(async () => {
        await ensureRoot();
        const meta = {
          id: id('auth'), agent, label, status: 'available', installation_id: null, host: null,
          provider_server_id: null, added_at: nowIso(), assigned_at: null, delivered_at: null,
          returned_at: null, uses: 0, error: null,
        };
        await fsp.mkdir(slotDir(meta.id), { recursive: true, mode: 0o700 });
        await writeFiles(meta.id, files);
        await writeMeta(meta);
        return publish(meta);
      });
    },

    /** Список без содержимого файлов; fingerprint — первые 12 hex sha256 главного файла (сверка, не секрет). */
    async list() {
      const out = [];
      for (const meta of await allMetas()) {
        let fingerprint = null;
        try {
          const buf = await fsp.readFile(path.join(slotDir(meta.id), 'home', AGENT_AUTH[meta.agent].required));
          fingerprint = createHash('sha256').update(buf).digest('hex').slice(0, 12);
        } catch { /* файла нет — без отпечатка */ }
        out.push({ ...publish(meta), fingerprint });
      }
      return out;
    },

    async summary() {
      const rows = await allMetas();
      const out = {};
      for (const agent of Object.keys(AGENT_AUTH)) {
        const mine = rows.filter((row) => row.agent === agent);
        if (!mine.length) continue;
        out[agent] = {
          total: mine.length,
          available: mine.filter((row) => row.status === 'available').length,
          assigned: mine.filter((row) => row.status === 'assigned').length,
          dirty: mine.filter((row) => row.status === 'dirty').length,
        };
      }
      return out;
    },

    async available(agent) {
      const name = agentOf(agent);
      return (await allMetas()).filter((row) => row.agent === name && row.status === 'available').length;
    },

    /** Свободный каталог агента под установку. Повтор той же установки возвращает тот же. Пусто — null. */
    claim(agent, installationId, info = {}) {
      const name = agentOf(agent);
      const idText = String(installationId || '');
      if (!idText) throw coded('no_installation');
      return locked(async () => {
        const rows = await allMetas();
        const mine = rows.find((row) => row.agent === name && row.status === 'assigned' && row.installation_id === idText);
        if (mine) return publish(mine);
        const free = rows.find((row) => row.agent === name && row.status === 'available');
        if (!free) return null;
        Object.assign(free, {
          status: 'assigned', installation_id: idText, host: info.host || null,
          provider_server_id: info.provider_server_id || null, assigned_at: nowIso(),
          delivered_at: null, error: null, uses: Number(free.uses || 0) + 1,
        });
        await writeMeta(free);
        return publish(free);
      });
    },

    /** Назначить конкретный слот установке. Повтор того же слота возвращает { slot, reused: true }. */
    claimSlot(slotId, installationId, info = {}) {
      const idText = String(installationId || '');
      if (!idText) throw coded('no_installation');
      return locked(async () => {
        const meta = await readMeta(slotId);
        if (meta.status === 'assigned' && meta.installation_id === idText) {
          return { slot: publish(meta), reused: true };
        }
        if (meta.status !== 'available') throw coded('slot_unavailable', 409);
        const rows = await allMetas();
        const other = rows.find((row) => row.agent === meta.agent && row.status === 'assigned' && row.installation_id === idText);
        if (other) throw coded('agent_already_assigned', 409);
        Object.assign(meta, {
          status: 'assigned', installation_id: idText, host: info.host || null,
          provider_server_id: info.provider_server_id || null, assigned_at: nowIso(),
          delivered_at: null, error: null, uses: Number(meta.uses || 0) + 1,
        });
        await writeMeta(meta);
        return { slot: publish(meta), reused: false };
      });
    },
    async assignedTo(installationId) {
      const idText = String(installationId || '');
      return (await allMetas()).filter((row) => row.status === 'assigned' && row.installation_id === idText).map(publish);
    },

    /** Только для воркера: файлы каталога для доставки на сервер. */
    async bundle(slotId) {
      const meta = await readMeta(slotId);
      return { ...publish(meta), files: await readFiles(meta.id, meta.agent) };
    },

    markDelivered(slotId, info = {}) {
      return locked(async () => {
        const meta = await readMeta(slotId);
        meta.delivered_at = nowIso();
        if (info.host) meta.host = info.host;
        meta.error = null;
        await writeMeta(meta);
        return publish(meta);
      });
    },

    /**
     * Возврат с сервера. files — то, что было на сервере (свежие токены). null — на сервер не доставлялся:
     * хранимая копия актуальна. Файлы merge берут только свои ключи, остальное остаётся от входа.
     */
    giveBack(slotId, files) {
      return locked(async () => {
        const meta = await readMeta(slotId);
        if (files) {
          const clean = cleanFiles(meta.agent, files);
          const merge = AGENT_AUTH[meta.agent].merge || {};
          const home = path.join(slotDir(meta.id), 'home');
          const ready = [];
          for (const file of clean) {
            const keys = merge[file.path];
            if (!keys) { ready.push(file); continue; }
            const before = await fsp.readFile(path.join(home, file.path), 'utf8').catch(() => '');
            const text = mergeJson(before, Buffer.from(file.content_b64, 'base64').toString('utf8'), keys);
            ready.push({ path: file.path, content_b64: Buffer.from(text).toString('base64') });
          }
          await writeFiles(meta.id, ready);
        }
        Object.assign(meta, {
          status: 'available', installation_id: null, host: null, provider_server_id: null,
          assigned_at: null, delivered_at: null, returned_at: nowIso(), error: null,
          last_installation_id: meta.installation_id || meta.last_installation_id || null,
        });
        await writeMeta(meta);
        return publish(meta);
      });
    },

    /**
     * Повторный вход в существующий слот (вход на сервере): файлы заменяются, состояние слота и привязка
     * к установке не меняются; у dirty сбрасывается ошибка — копия снова свежая. merge для cursor cli-config.
     */
    replaceFiles(slotId, files, { label } = {}) {
      return locked(async () => {
        const meta = await readMeta(slotId);
        const clean = cleanFiles(meta.agent, files);
        const merge = AGENT_AUTH[meta.agent].merge || {};
        const home = path.join(slotDir(meta.id), 'home');
        const ready = [];
        for (const file of clean) {
          const keys = merge[file.path];
          if (!keys) { ready.push(file); continue; }
          const before = await fsp.readFile(path.join(home, file.path), 'utf8').catch(() => '');
          const text = mergeJson(before, Buffer.from(file.content_b64, 'base64').toString('utf8'), keys);
          ready.push({ path: file.path, content_b64: Buffer.from(text).toString('base64') });
        }
        await writeFiles(meta.id, ready);
        meta.relogin_at = nowIso();
        if (meta.status === 'dirty') meta.error = null;
        const newLabel = String(label || '').trim().slice(0, 120);
        if (newLabel) meta.label = newLabel;
        await writeMeta(meta);
        return publish(meta);
      });
    },

    /** Слот без файлов: для проверки агента перед перелогином. */
    async get(slotId) {
      return publish(await readMeta(slotId));
    },

    markDirty(slotId, error = 'auth_pull_failed') {
      return locked(async () => {
        const meta = await readMeta(slotId);
        Object.assign(meta, {
          status: 'dirty', error: String(error).slice(0, 200),
          last_installation_id: meta.installation_id || meta.last_installation_id || null,
          installation_id: null, returned_at: nowIso(),
        });
        await writeMeta(meta);
        return publish(meta);
      });
    },

    /** Ручной возврат в available: dirty — всегда, assigned — только force (каталог мог остаться на сервере). */
    release(slotId, { force = false } = {}) {
      return locked(async () => {
        const meta = await readMeta(slotId);
        if (meta.status === 'available') return publish(meta);
        if (meta.status === 'assigned' && !force) throw coded('assigned', 409);
        Object.assign(meta, {
          status: 'available', installation_id: null, host: null, provider_server_id: null,
          assigned_at: null, delivered_at: null, error: null, returned_at: nowIso(),
        });
        await writeMeta(meta);
        return publish(meta);
      });
    },

    /** Убирает каталог из хранилища переносом в auths-removed/. Занятый не трогает. */
    remove(slotId) {
      return locked(async () => {
        const meta = await readMeta(slotId);
        if (meta.status === 'assigned') throw coded('assigned', 409);
        await fsp.mkdir(removedRoot, { recursive: true, mode: 0o700 });
        await fsp.rename(slotDir(meta.id), path.join(removedRoot, meta.id + '-' + Date.now()));
        return { removed: true, id: meta.id };
      });
    },
  };
  return store;
}
