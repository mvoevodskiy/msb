/**
 * Наследование параметров подключения по умолчанию от основного бота (default)
 * для нового дополнительного бота.
 * Копирует только настройки подключения (active, disabled, models, efforts, fallbacks
 * в ext-providers.json и engine/authMode/hasSubscriptionAuth/extAuthBypass/ccModel/ccEffort/permissionMode
 * в state.json), никогда не переносит сессии и не перезаписывает уже настроенный доп. бот.
 * Ключи провайдеров из default/.env наследуются read-only через provider-env-inherit.mjs.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import { resolveClaudeCreds, botEnvFilePath, defaultBotEnvFilePath } from '../../shared/provider-env-inherit.mjs';
import { botId, readBotState } from './paths.mjs';
import { getProvider, isProviderId } from './providers.mjs';
import { providerConfigured } from './env.mjs';
import { loadStore, saveStore, storePath } from './store.mjs';
import { updateBotState } from './state-update.mjs';

async function fileExists(file) {
  try {
    await fs.access(file);
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }
}

async function readOwnerFromEnvFile(file) {
  try {
    const raw = await fs.readFile(file, 'utf8');
    let admin = '';
    let owner = '';
    for (const line of raw.split(/\r?\n/)) {
      if (line.trimStart().startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      const val = line.slice(eq + 1).trim().replace(/^(["'])(.*)\1$/, '$2');
      if (key === 'ADMIN_ID') admin = val;
      else if (key === 'OWNER_USER_ID') owner = val;
    }
    return (admin || owner || '').trim();
  } catch (err) {
    if (err?.code === 'ENOENT') return '';
    throw err;
  }
}

async function ownersCompatible(env, home) {
  const defaultOwner = await readOwnerFromEnvFile(defaultBotEnvFilePath(env, home));
  if (!defaultOwner) return true;
  const currentFileOwner = await readOwnerFromEnvFile(botEnvFilePath(env, home));
  const runningOwner = String(env.ADMIN_ID || env.OWNER_USER_ID || '').trim();
  const currentOwner = runningOwner || currentFileOwner;
  if (!currentOwner) return true;
  return currentOwner === defaultOwner;
}

function defaultEnvFor(env) {
  const next = { ...env, MSB_BOT_ID: 'default' };
  delete next.JARVIS_BOT_ID;
  return next;
}

async function resolveDefaultConnection(env, home) {
  const defEnv = defaultEnvFor(env);
  const defStoreFile = storePath(defEnv, home);
  const hasDefStore = await fileExists(defStoreFile);
  const defStore = hasDefStore ? await loadStore(defEnv, home) : null;
  const defState = await readBotState(defEnv, home);

  if (defState.engine === 'oc') {
    return {
      ok: true,
      engine: 'oc',
      providerId: defStore?.active ?? null,
      defStore,
      defState,
    };
  }

  let candidate = null;
  if (defStore) {
    if (isProviderId(defStore.active)) {
      candidate = defStore.active;
    } else if (isProviderId(defState.extAuthBypass)) {
      candidate = defState.extAuthBypass;
    }
  } else if (isProviderId(defState.extAuthBypass)) {
    candidate = defState.extAuthBypass;
  } else if (defState.authMode || resolveClaudeCreds(defEnv, home).ok) {
    candidate = 'claude';
  }

  if (!candidate) return { ok: false, reason: 'default-not-configured' };

  if (candidate === 'claude') {
    const claudeReady =
      (defState.authMode === 'subscription' && Boolean(defState.hasSubscriptionAuth)) ||
      Boolean(defState.authMode && !defState.extAuthBypass) ||
      resolveClaudeCreds(defEnv, home).ok;
    if (!claudeReady) return { ok: false, reason: 'default-not-configured' };
  } else {
    const provider = getProvider(candidate);
    if (!provider) return { ok: false, reason: 'default-not-configured' };
    const configured = await providerConfigured(provider, defEnv, home, defState);
    if (!configured) return { ok: false, reason: 'default-not-configured' };
  }

  return {
    ok: true,
    engine: 'cc',
    providerId: candidate,
    defStore,
    defState,
  };
}

/**
 * Наследует параметры подключения от основного бота (default) в новый дополнительный бот.
 * Идемпотентно: если у дополнительного бота уже есть ext-providers.json или собственное
 * подключение в state.json, ничего не перезаписывает.
 *
 * @returns {Promise<{ inherited: boolean, reason: string, providerId?: string | null, engine?: string }>}
 */
export async function inheritDefaultConnection(env = process.env, home = env.HOME || os.homedir()) {
  if (botId(env) === 'default') {
    return { inherited: false, reason: 'is-default' };
  }

  const targetStoreFile = storePath(env, home);
  if (await fileExists(targetStoreFile)) {
    return { inherited: false, reason: 'already-initialized' };
  }

  const targetState = await readBotState(env, home);
  if (targetState.engine === 'oc' || targetState.authMode || targetState.extAuthBypass) {
    return { inherited: false, reason: 'already-initialized' };
  }

  if (!(await ownersCompatible(env, home))) {
    return { inherited: false, reason: 'owner-mismatch' };
  }

  const source = await resolveDefaultConnection(env, home);
  if (!source.ok) {
    return { inherited: false, reason: source.reason || 'default-not-configured' };
  }

  const { engine, providerId, defStore, defState } = source;
  const inheritedStore = {
    version: 1,
    active: providerId,
    disabled: defStore ? [...defStore.disabled] : [],
    sessions: {},
    models: defStore ? structuredClone(defStore.models) : {},
    efforts: defStore ? structuredClone(defStore.efforts) : {},
    fallbacks: defStore ? structuredClone(defStore.fallbacks) : {},
    switchedAt: null,
  };
  await saveStore(inheritedStore, env, home);

  await updateBotState((state) => {
    if (state.engine === 'oc' || state.authMode || state.extAuthBypass) {
      return null;
    }
    if (engine === 'oc') {
      state.engine = 'oc';
    } else if (providerId === 'claude') {
      state.engine = 'cc';
      if (defState.authMode) state.authMode = defState.authMode;
      if (defState.hasSubscriptionAuth) state.hasSubscriptionAuth = true;
      delete state.extAuthBypass;
    } else if (providerId) {
      state.engine = 'cc';
      state.authMode = 'subscription';
      state.hasSubscriptionAuth = true;
      state.extAuthBypass = providerId;
    }
    if (state.ccModel === undefined && defState.ccModel !== undefined) state.ccModel = defState.ccModel;
    if (state.ccEffort === undefined && defState.ccEffort !== undefined) state.ccEffort = defState.ccEffort;
    if (state.permissionMode === undefined && defState.permissionMode !== undefined) state.permissionMode = defState.permissionMode;
    return state;
  }, env, home);

  return {
    inherited: true,
    reason: 'inherited',
    providerId: engine === 'oc' ? 'openclaw' : providerId,
    engine,
  };
}
