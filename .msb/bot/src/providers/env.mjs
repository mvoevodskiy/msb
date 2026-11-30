/**
 * Provider credential file fallback and writes; stock Claude/native Codex keep
 * their existing auth routes. Writes share core [env queue](../../shared/env-writes.mjs).
 * AI provider keys: process → bot → default (readonly inherit) → root —
 * [provider-env-inherit](../../shared/provider-env-inherit.mjs).
 * [Tests](./tests/env.test.mjs), [env-write-order](../../../../.msb/bot/tests/env-write-order.test.mjs).
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getProvider } from './providers.mjs';
import { botDir, msbRoot } from './paths.mjs';
import profile from '../../shared/profile.cjs';
import { serializeEnvMutation } from '../../shared/env-writes.mjs';
import { readEnvKeyChain, resolveQwenKey } from '../../shared/provider-env-inherit.mjs';

/** Per-bot .env — как у штатного setEnvVar при MSB_BOT_ID. */
export function botEnvPath(env = process.env, home = env.HOME || os.homedir()) {
  return path.join(botDir(env, home), '.env');
}

export function globalEnvPath(home, env = process.env) {
  return path.join(msbRoot(home, env), '.env');
}

function parseEnvFile(text) {
  const rows = [];
  for (const line of text.split(/\n/)) {
    if (!line || line.trimStart().startsWith('#')) {
      rows.push({ kind: 'raw', text: line });
      continue;
    }
    const eq = line.indexOf('=');
    if (eq <= 0) {
      rows.push({ kind: 'raw', text: line });
      continue;
    }
    rows.push({ kind: 'kv', key: line.slice(0, eq), value: line.slice(eq + 1) });
  }
  return rows;
}

function serializeEnv(rows) {
  return rows
    .map((r) => (r.kind === 'kv' ? `${r.key}=${r.value}` : r.text))
    .join('\n')
    .replace(/\n*$/, '\n');
}

export async function readEnvKey(key, env = process.env, home = env.HOME || os.homedir()) {
  return readEnvKeyChain(key, env, home);
}

export async function writeEnvKey(key, value, env = process.env, home = env.HOME || os.homedir()) {
  const file = botEnvPath(env, home);
  return serializeEnvMutation(async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    let rows = [];
    try {
      rows = parseEnvFile(await fs.readFile(file, 'utf8'));
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    const trimmed = String(value).trim();
    const idx = rows.findIndex((r) => r.kind === 'kv' && r.key === key);
    if (idx >= 0) rows[idx].value = trimmed;
    else {
      if (rows.length && rows[rows.length - 1].kind === 'raw' && rows[rows.length - 1].text === '') {
        /* keep */
      } else if (rows.length) rows.push({ kind: 'raw', text: '' });
      rows.push({ kind: 'kv', key, value: trimmed });
    }
    const tmp = `${file}.tmp.${process.pid}`;
    await fs.writeFile(tmp, serializeEnv(rows), { mode: 0o600 });
    await fs.rename(tmp, file);
    profile.setEnvValue(env, key, trimmed);
    return trimmed;
  });
}

export async function providerConfigured(provider, env = process.env, home = env.HOME || os.homedir(), state) {
  if (provider.id === 'codex') {
    const { hasNativeCodexAuth, selectedCodexProfileDir } = await import('./codex-native.mjs');
    const directory = await selectedCodexProfileDir(env, home, state).catch(() => null);
    if (!directory) return false;
    if (await hasNativeCodexAuth(home, directory)) return true;
  }
  if (provider.id === 'cursor') {
    const { hasNativeCursorAuth } = await import('./cursor-auth.mjs');
    if (await hasNativeCursorAuth(home)) return true;
  }
  if (provider.id === 'grok') {
    const { hasNativeGrokAuth } = await import('./grok-auth.mjs');
    if (await hasNativeGrokAuth(env, home)) return true;
  }
  if (provider.id === 'openai') {
    const { openaiCompatConfigured } = await import('./openai-compat.mjs');
    return openaiCompatConfigured(env, home);
  }
  if (provider.id === 'qwen') return Boolean(await resolveQwenKey(env, home));
  const keys = [provider.envKey, ...(provider.altEnvKeys || [])];
  for (const key of keys) {
    if (await readEnvKey(key, env, home)) return true;
  }
  return false;
}

export async function configuredMap(env = process.env, home = env.HOME || os.homedir()) {
  const { PROVIDERS } = await import('./providers.mjs');
  const out = {};
  for (const p of PROVIDERS) out[p.id] = await providerConfigured(p, env, home);
  return out;
}

export async function saveProviderSecret(providerId, secret, env = process.env, home = env.HOME || os.homedir()) {
  const p = getProvider(providerId);
  if (!p) throw new Error(`unknown provider: ${providerId}`);
  if (p.authViaStock) throw new Error('claude auth goes through stock menu');
  const value = String(secret).trim();
  if (value.length < 8) throw new Error('Ключ слишком короткий.');
  if (/\s/.test(value)) throw new Error('В ключе не должно быть пробелов.');
  await writeEnvKey(p.envKey, value, env, home);
  // Зеркала, которые читают сами CLI
  if (providerId === 'qwen') {
    await writeEnvKey('DASHSCOPE_API_KEY', value, env, home);
  }
  if (providerId === 'codex' && value.startsWith('sk-')) {
    await writeEnvKey('OPENAI_API_KEY', value, env, home);
  }
  return p.envKey;
}
