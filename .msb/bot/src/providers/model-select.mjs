/**
 * Explicit model per agent, limited to the models available to that agent now.
 * - discoverModels: live listing where the agent supports it (CLI list / its own
 *   cache), cached briefly per bot; null means "cannot be listed", not "none".
 * - markModelUnavailable / unavailableModels: runtime "model unavailable" errors
 *   (quota, plan, outage) park a model for a while.
 * - resolveTurnModel: preferred → configured fallbacks → listed models, skipping
 *   unavailable ones; reports whether and why it fell back.
 * - mapEffort: effort in the agent's native form where it has one.
 * Agent differences live only here and in the adapters, never in prompts.
 * Checks: tests/model-select.test.mjs.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { botDir } from './paths.mjs';
import { findBin, resolveCursorBin } from './adapters/run-cli.mjs';
import { enrichPath } from './ensure-cli.mjs';
import { isClaudeModelAlias } from './codex-native.mjs';

export const DISCOVERY_TTL_MS = 10 * 60_000;
export const UNAVAILABLE_TTL_MS = 30 * 60_000;
const FILE = 'model-availability.json';

const UNAVAILABLE_RE = new RegExp([
  /model\b.{0,60}\b(?:not (?:found|available|supported|allowed|enabled)|unavailable|does(?:n't| not) exist|is not accessible|no access|deprecated|retired)/.source,
  /(?:unknown|invalid|unsupported|unrecognized) model/.source,
  /model_not_found|model_not_available/.source,
  /(?:usage|rate|request) limit/.source,
  /hit your (?:usage )?limit/.source,
  /(?:exceeded|out of|insufficient)\W{0,3}(?:your )?(?:quota|credits?)/.source,
  /not included in your (?:plan|subscription)|upgrade your plan/.source,
  /(?:модель|model).{0,40}(?:недоступна|не найдена|не поддерживается)/.source,
  /overloaded|over capacity/.source,
].join('|'), 'i');

export function isModelUnavailableError(text) {
  return UNAVAILABLE_RE.test(String(text || ''));
}

function storeFile(env, home) {
  return path.join(botDir(env, home), FILE);
}

async function readStore(env, home) {
  try {
    const data = JSON.parse(await fs.readFile(storeFile(env, home), 'utf8'));
    return data && typeof data === 'object'
      ? { discovered: data.discovered || {}, unavailable: data.unavailable || {}, ...(data.last ? { last: data.last } : {}) }
      : { discovered: {}, unavailable: {} };
  } catch { return { discovered: {}, unavailable: {} }; }
}

async function writeStore(store, env, home) {
  const file = storeFile(env, home);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = file + '.' + randomUUID();
  await fs.writeFile(tmp, JSON.stringify(store) + '\n', { mode: 0o600 });
  await fs.rename(tmp, file);
}

function runCapture(bin, args, env, timeoutMs = 10_000) {
  return new Promise(resolve => {
    let out = '';
    let child;
    try { child = spawn(bin, args, { env, stdio: ['ignore', 'pipe', 'pipe'] }); } catch { resolve(''); return; }
    const timer = setTimeout(() => { try { child.kill('SIGTERM'); } catch { /* ignore */ } }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => { out += chunk; });
    child.on('error', () => { clearTimeout(timer); resolve(''); });
    child.on('close', code => { clearTimeout(timer); resolve(code === 0 ? out : ''); });
  });
}

/** "id - Label", "id  Label" or a bare id per line. */
export function parseModelList(text) {
  const ids = [];
  for (const line of String(text || '').split(/\n/)) {
    const t = line.replace(/[\u200b-\u200d\ufeff]/g, '').trim();
    if (!t || /^(available|model|models|name)\b/i.test(t)) continue;
    const m = /^([a-z0-9][a-z0-9._:/\[\]=,-]*)(?:\s+[-—]\s+|\s{2,}|$)/i.exec(t);
    if (m && m[1].length < 96 && !ids.includes(m[1])) ids.push(m[1]);
  }
  return ids;
}

async function readJsonModels(file) {
  try {
    const data = JSON.parse(await fs.readFile(file, 'utf8'));
    const list = Array.isArray(data?.models) ? data.models : [];
    return list.map(m => String(m.slug || m.id || '').trim()).filter(id => id && !id.includes('auto-review') && !id.includes('reserve'));
  } catch { return []; }
}

/** Live listing per agent. Returns null when the agent offers no listing. */
export async function listLiveModels(providerId, { env = process.env, home = env.HOME || os.homedir(), profileDir } = {}) {
  const childEnv = { ...env, PATH: enrichPath(env, home) };
  if (providerId === 'cursor') {
    const bin = resolveCursorBin(childEnv);
    if (!bin) return null;
    const ids = parseModelList(await runCapture(bin, ['models'], childEnv) || await runCapture(bin, ['--list-models'], childEnv));
    return ids.length ? ids : null;
  }
  if (providerId === 'grok') {
    const bin = findBin('grok', childEnv) || findBin('grok-build', childEnv);
    if (!bin) return null;
    const ids = parseModelList(await runCapture(bin, ['models'], childEnv));
    return ids.length ? ids : null;
  }
  if (providerId === 'codex') {
    const ids = await readJsonModels(path.join(profileDir || env.CODEX_HOME || path.join(home, '.codex'), 'models_cache.json'));
    return ids.length ? ids : null;
  }
  return null; // claude aliases, qwen, openai-compatible: no reliable listing
}

/** Cached discovery (TTL per bot). */
export async function discoverModels(providerId, { env = process.env, home = env.HOME || os.homedir(), now = Date.now(), force = false, list = listLiveModels, profileDir } = {}) {
  const store = await readStore(env, home);
  const hit = store.discovered[providerId];
  if (!force && hit && now - hit.at < DISCOVERY_TTL_MS) return hit.ids;
  const ids = await list(providerId, { env, home, profileDir }).catch(() => null);
  store.discovered[providerId] = { at: now, ids: Array.isArray(ids) && ids.length ? ids : null };
  await writeStore(store, env, home).catch(() => {});
  return store.discovered[providerId].ids;
}

export async function markModelUnavailable(providerId, model, reason = '', { env = process.env, home = env.HOME || os.homedir(), now = Date.now(), ttl = UNAVAILABLE_TTL_MS } = {}) {
  if (!model) return;
  const store = await readStore(env, home);
  store.unavailable[providerId] ||= {};
  store.unavailable[providerId][model] = { until: now + ttl, reason: String(reason).slice(0, 200) };
  await writeStore(store, env, home);
}

export async function unavailableModels(providerId, { env = process.env, home = env.HOME || os.homedir(), now = Date.now() } = {}) {
  const rows = (await readStore(env, home)).unavailable[providerId] || {};
  return Object.keys(rows).filter(id => rows[id]?.until > now);
}

const EFFORT_SUFFIX = /-(?:minimal|low|medium|high|xhigh|max)(?=(?:-fast)?$)/;

/** Base id without a native effort suffix, for matching a preference to its variants. */
export function modelBase(id) {
  return String(id || '').replace(/-fast$/, '').replace(EFFORT_SUFFIX, '');
}

/**
 * Native effort form. Cursor encodes effort in model variants (name-high, name-xhigh…),
 * so the variant is chosen from the listed models; agents with a separate flag
 * (Claude, Codex) handle effort in their own adapter; others have none.
 */
export async function cursorEfforts(model,env,home) {
  const ids = await discoverModels('cursor',{env,home}).catch(()=>null);
  return ['minimal','low','medium','high','xhigh','max'].filter(level =>
    mapEffort('cursor',model,level,ids).effort);
}

export function mapEffort(providerId, model, effort, available) {
  if (!model || !effort || providerId !== 'cursor' || !Array.isArray(available)) return { model, effort: null };
  const fast = /-fast$/.test(model) ? '-fast' : '';
  const base = modelBase(model);
  for (const candidate of [base + '-' + effort + fast, base + '-' + effort]) {
    if (available.includes(candidate)) return { model: candidate, effort };
  }
  return { model, effort: null };
}

/**
 * Choose the model for a turn. available: listed ids or null (unknown, nothing is
 * filtered by listing). A preferred model also matches its listed effort variants.
 */
export function resolveTurnModel({ preferred, fallbacks = [], available = null, unavailable = [] }) {
  const blocked = new Set(unavailable);
  const listed = id => available == null || available.includes(id) || available.some(a => modelBase(a) === modelBase(id));
  // An id the agent lists itself is its own model, even when it looks like a Claude name.
  const usable = id => Boolean(id) && (available?.includes(id) || !isClaudeModelAlias(id)) && listed(id) && !blocked.has(id);
  const why = () => (preferred && blocked.has(preferred) ? 'unavailable' : 'not-listed');
  for (const id of [preferred, ...fallbacks].filter(Boolean)) {
    if (usable(id)) return { model: id, requested: preferred || null, fellBack: id !== preferred, reason: id !== preferred ? why() : null };
  }
  if (Array.isArray(available) && (preferred || fallbacks.length)) {
    // Prefer another variant of the same model family, then anything listed.
    const family = preferred ? available.find(id => !blocked.has(id) && modelBase(id) === modelBase(preferred)) : null;
    const next = family || available.find(id => !blocked.has(id) && id !== 'auto' && id !== 'default');
    if (next) return { model: next, requested: preferred || null, fellBack: true, reason: why() };
  }
  return { model: null, requested: preferred || null, fellBack: Boolean(preferred), reason: preferred ? 'none-available' : 'not-chosen' };
}

export function modelNotice(choice, providerTitle) {
  if (!choice) return '';
  if (choice.reason === 'not-chosen') return 'ℹ️ Модель для ' + providerTitle + ' не выбрана — работает модель агента по умолчанию. Выбрать: /settings → «🧠 Модель».';
  if (!choice.fellBack) return '';
  if (!choice.model) return 'ℹ️ Модель ' + choice.requested + ' сейчас недоступна, а замены нет — работает модель агента по умолчанию.';
  return 'ℹ️ Модель ' + (choice.requested || '—') + ' сейчас недоступна — ход выполнен на ' + choice.model + '.';
}


// Agents whose model the core chooses per turn. Claude keeps its own catalogue;
// Codex keeps its profile preference unless it must fall back.
const SUPERVISED = new Set(['cursor', 'grok', 'qwen', 'openai', 'codex']);
const NO_CATALOG_DEFAULT = new Set(['openai', 'codex']);

export function supervisesModel(providerId) {
  return SUPERVISED.has(providerId);
}

/**
 * The model for one turn: a topic-pinned model wins; otherwise the owner's choice
 * (or the catalogue default) → configured fallbacks → listed variants/models,
 * skipping models parked as unavailable and the ones already tried this turn.
 * pass: what the core sends to the agent explicitly (undefined = the agent's own preference).
 */
export async function chooseTurnModel({ providerId, explicit, pinned, effort, exclude = [], env = process.env,
  home = env.HOME || os.homedir(), now = Date.now(), list, store: given } = {}) {
  if (!supervisesModel(providerId)) return null;
  if (pinned && String(pinned).trim()) {
    const id = String(pinned).trim();
    return { model: id, pass: id, requested: id, fellBack: false, reason: null, pinned: true, notice: '' };
  }
  const { loadStore } = await import('./store.mjs');
  const { PROVIDER_MODELS, providerTitle } = await import('./models-catalog.mjs');
  const store = given || await loadStore(env, home).catch(() => ({ models: {}, fallbacks: {}, efforts: {} }));
  const saved = typeof store.models?.[providerId] === 'string' ? store.models[providerId].trim() : '';
  const fromCore = explicit && !isClaudeModelAlias(explicit) ? String(explicit).trim() : '';
  const preferred = fromCore || saved || (NO_CATALOG_DEFAULT.has(providerId) ? '' : PROVIDER_MODELS[providerId]?.[0]?.id || '');
  const fallbacks = Array.isArray(store.fallbacks?.[providerId]) ? store.fallbacks[providerId].filter(id => id && id !== preferred) : [];
  const available = await discoverModels(providerId, { env, home, now, ...(list ? { list } : {}) }).catch(() => null);
  const unavailable = [...await unavailableModels(providerId, { env, home, now }).catch(() => []), ...exclude];
  const choice = resolveTurnModel({ preferred, fallbacks, available, unavailable });
  const wantEffort = effort || (typeof store.efforts?.[providerId] === 'string' ? store.efforts[providerId].trim() : '');
  if (choice.model && wantEffort) choice.model = mapEffort(providerId, choice.model, wantEffort, available?.filter(id=>!unavailable.includes(id))).model;
  // Codex reads its own profile preference; an explicit id is sent only when it must differ.
  // These agents keep their own configured default (profile / endpoint settings).
  if (NO_CATALOG_DEFAULT.has(providerId) && choice.reason === 'not-chosen') { choice.reason = null; choice.fellBack = false; }
  const pass = providerId === 'codex' ? (choice.fellBack && choice.model ? choice.model : undefined) : choice.model || undefined;
  return { ...choice, pass, pinned: false, notice: modelNotice(choice, providerTitle(providerId)) };
}

/** The model that actually served the last turn of this bot, for /status. */
export async function recordLastTurnModel(providerId, model, { env = process.env, home = env.HOME || os.homedir(), now = Date.now() } = {}) {
  const store = await readStore(env, home);
  await writeStore({ ...store, last: { providerId, model: model || null, at: now } }, env, home);
}

export async function readLastTurnModel({ env = process.env, home = env.HOME || os.homedir() } = {}) {
  return (await readStore(env, home)).last || null;
}

/**
 * The listed model closest to a wanted one: same family word (for a Claude alias such as
 * "opus" the newest listed Opus), newest version, not a "-fast" variant, then the wanted
 * effort as a listed variant. Null when the list has nothing of that family.
 */
export function equivalentModel(available, wanted, effort) {
  if (!Array.isArray(available) || !wanted) return null;
  const family = /opus|sonnet|haiku|fable/i.exec(String(wanted))?.[0]?.toLowerCase() || modelBase(wanted).toLowerCase();
  const bases = [...new Set(available.filter(id => id.toLowerCase().includes(family) && !/-fast$/.test(id)).map(modelBase))];
  if (!bases.length) return null;
  const version = id => (id.match(/\d+(?:\.\d+)?/g) || []).map(Number);
  bases.sort((a, b) => {
    const x = version(a), y = version(b);
    for (let i = 0; i < Math.max(x.length, y.length); i++) if ((y[i] || 0) !== (x[i] || 0)) return (y[i] || 0) - (x[i] || 0);
    return a.length - b.length;
  });
  const base = bases[0];
  for (const e of [effort, 'high'].filter(Boolean)) {
    for (const candidate of [base + '-' + e, base + '-thinking-' + e]) if (available.includes(candidate)) return candidate;
  }
  return available.includes(base) ? base : available.find(id => modelBase(id) === base) || null;
}
