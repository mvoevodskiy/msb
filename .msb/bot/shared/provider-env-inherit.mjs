/**
 * Read-only наследование AI provider keys от основного бота (`default`).
 * Запись остаётся per-bot ([env/store](../src/env/store.mjs), overlay writeEnvKey).
 * Цепочка: process → bots/<id>/.env → bots/default/.env (при совпадении владельца) → <root>/.env.
 * [Контракт](../tests/reference/parity-env-provider-inherit-contract.txt).
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import profile from './profile.cjs';
import { sameServiceOwner } from './service-env.mjs';

/** Ключи подключения к AI-провайдерам; BOT_TOKEN и прочие сервисы не входят. */
export const INHERITABLE_PROVIDER_KEYS = Object.freeze([
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'MSB_ANTHROPIC_API_KEY',
  'IIA_ANTHROPIC_API_KEY',
  'CURSOR_API_KEY',
  'XAI_API_KEY',
  'CODEX_ACCESS_TOKEN',
  'OPENAI_API_KEY',
  'QWEN_API_KEY',
  'DASHSCOPE_API_KEY',
  'OPENAI_COMPAT_API_KEY',
  'OPENAI_COMPAT_BASE_URL',
]);

const INHERITABLE = new Set(INHERITABLE_PROVIDER_KEYS);

export function isInheritableProviderKey(key) {
  return INHERITABLE.has(String(key || ''));
}

export function botEnvFilePath(env = process.env, home = env.HOME || os.homedir(), id = profile.botId(env)) {
  return path.join(profile.resolveProfile(env, home).root, 'bots', id, '.env');
}

export function defaultBotEnvFilePath(env = process.env, home = env.HOME || os.homedir()) {
  return botEnvFilePath(env, home, 'default');
}

export function rootEnvFilePath(env = process.env, home = env.HOME || os.homedir()) {
  return path.join(profile.resolveProfile(env, home).root, '.env');
}

function candidateKeys(key) {
  if (key.startsWith('MSB_')) return [key, `IIA_${key.slice(4)}`];
  if (key.startsWith('IIA_')) return [key, `MSB_${key.slice(4)}`];
  return [key];
}

function parseEnvFile(text) {
  const values = new Map();
  for (const line of text.split('\n')) {
    if (line.trimStart().startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq);
    if (!values.has(key)) values.set(key, line.slice(eq + 1).trim());
    const setting = key.trim();
    if (setting === 'ADMIN_ID' || setting === 'OWNER_USER_ID' || setting === 'ANTHROPIC_BASE_URL') {
      const value = line.slice(eq + 1).trim().replace(/^(["'])(.*)\1$/, '$2');
      values.set(setting, value);
    }
  }
  return values;
}

function fileValue(values, key) {
  const alias = candidateKeys(key).find(candidate => values.has(candidate));
  return values.get(alias) || '';
}

function processValue(key, env) {
  const value = profile.envValue(env, key);
  if (value?.trim()) return value.trim();
  if (key.startsWith('MSB_') && value !== undefined) return '';
  return null;
}

async function readFileValues(file) {
  try {
    return parseEnvFile(await fsp.readFile(file, 'utf8'));
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
    return new Map();
  }
}

function peekFileValues(file) {
  try {
    return parseEnvFile(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
    return new Map();
  }
}

function allowsDefault(keys, env) {
  return profile.botId(env) !== 'default' && keys.every(isInheritableProviderKey);
}

function selectedValues(keys, get) {
  return new Map(keys.map(key => [key, get(key) || '']));
}

/** Credential layers are evaluated in priority order, without combining aliases across files. */
export async function* providerEnvLayers(keys, env = process.env, home = env.HOME || os.homedir()) {
  yield selectedValues(keys, key => processValue(key, env));
  const current = await readFileValues(botEnvFilePath(env, home));
  yield selectedValues(keys, key => fileValue(current, key));
  if (allowsDefault(keys, env)) {
    const defaultValues = await readFileValues(defaultBotEnvFilePath(env, home));
    if (sameServiceOwner(env, current, defaultValues)) {
      yield selectedValues(keys, key => fileValue(defaultValues, key));
    }
  }
  const root = await readFileValues(rootEnvFilePath(env, home));
  yield selectedValues(keys, key => fileValue(root, key));
}

function* peekProviderEnvLayers(keys, env, home, extraKeys = [], { ownedRoot = false } = {}) {
  const selected = [...keys, ...extraKeys];
  yield { scope: 'process', values: selectedValues(selected, key => processValue(key, env)) };
  const current = peekFileValues(botEnvFilePath(env, home));
  yield { scope: 'current', values: selectedValues(selected, key => fileValue(current, key)) };
  if (allowsDefault(keys, env)) {
    const defaultValues = peekFileValues(defaultBotEnvFilePath(env, home));
    if (sameServiceOwner(env, current, defaultValues)) {
      yield { scope: 'default', values: selectedValues(selected, key => fileValue(defaultValues, key)) };
    }
  }
  const root = peekFileValues(rootEnvFilePath(env, home));
  if (!ownedRoot || sameServiceOwner(env, current, root)) {
    yield { scope: 'root', values: selectedValues(selected, key => fileValue(root, key)) };
  }
}

export async function readEnvKeyChain(key, env = process.env, home) {
  const fromProcess = processValue(key, env);
  if (fromProcess !== null) return fromProcess;
  for await (const values of providerEnvLayers([key], env, home)) {
    if (values.get(key)) return values.get(key);
  }
  return '';
}

export function peekEnvKeyChain(key, env = process.env, home = env.HOME || os.homedir()) {
  const fromProcess = processValue(key, env);
  if (fromProcess !== null) return fromProcess;
  for (const { values } of peekProviderEnvLayers([key], env, home)) {
    if (values.get(key)) return values.get(key);
  }
  return '';
}

/** Inherit Claude auth only for its usual endpoint. Custom endpoint setup stays local. */
export function resolveClaudeCreds(env = process.env, home = env.HOME || os.homedir()) {
  const keys = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'MSB_ANTHROPIC_API_KEY'];
  const extras = ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN'];
  const endpoint = env.ANTHROPIC_BASE_URL || '';
  for (const { scope, values } of peekProviderEnvLayers(keys, env, home, extras)) {
    const oauth = values.get(keys[0]);
    const anthropic = values.get(keys[1]) || values.get(keys[2]);
    const fileEndpoint = values.get(extras[0]);
    const authToken = values.get(extras[1]);
    if (scope === 'process') {
      if (oauth || anthropic || env.ANTHROPIC_AUTH_TOKEN) return { oauth, anthropic, ok: true };
    } else if (scope === 'current') {
      // A configured file endpoint cannot supply credentials to a different running endpoint.
      if (fileEndpoint && fileEndpoint !== endpoint) break;
      if (oauth || anthropic) return { oauth, anthropic, ok: true };
      if (endpoint || fileEndpoint || authToken) break;
    } else if (!fileEndpoint && !authToken && (oauth || anthropic)) {
      return { oauth, anthropic, ok: true };
    }
  }
  return { oauth: '', anthropic: '', ok: false };
}

/** Only subscription OAuth may be added to the isolated Claude environment. */
export function resolveSavedClaudeOAuth(env = process.env, home = env.HOME || os.homedir()) {
  const oauthKey = 'CLAUDE_CODE_OAUTH_TOKEN';
  if (env[oauthKey]?.trim()) return env[oauthKey];
  const apiKeys = ['ANTHROPIC_API_KEY', 'MSB_ANTHROPIC_API_KEY', 'IIA_ANTHROPIC_API_KEY'];
  const settings = ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN'];
  if ([...apiKeys, ...settings].some(key => env[key])) return '';
  for (const { scope, values } of peekProviderEnvLayers([oauthKey, ...apiKeys], env, home, settings, { ownedRoot: true })) {
    if (scope === 'process') continue;
    if ([...apiKeys, ...settings].some(key => values.get(key))) {
      if (scope === 'current') return '';
      continue;
    }
    const oauth = values.get(oauthKey);
    if (oauth) return oauth;
  }
  return '';
}

/** Qwen's primary and DashScope spellings are aliases at each layer. */
export async function resolveQwenKey(env = process.env, home) {
  const keys = ['QWEN_API_KEY', 'DASHSCOPE_API_KEY'];
  for await (const values of providerEnvLayers(keys, env, home)) {
    const key = values.get(keys[0]) || values.get(keys[1]);
    if (key) return key;
  }
  return '';
}
