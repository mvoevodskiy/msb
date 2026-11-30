/**
 * External integrations for bots of the same owner on one installation.
 * Only missing service groups are borrowed. The bot's own env file stays its
 * write target, so rotating a default key takes effect on the next use.
 */
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import profile from './profile.cjs';

const GROUPS = [
  ['DEEPGRAM_API_KEY', 'DEEPGRAM_PROJECT_ID'], ['STT_LANGUAGE'],
  ['VOYAGE_API_KEY'], ['OPENROUTER_API_KEY'], ['SERPER_API_KEY'], ['BRAVE_API_KEY'],
  ['GITHUB_TOKEN', 'GITHUB_TOKEN_FINE', 'GITHUB_TOKEN_CLASSIC', 'GH_TOKEN', 'GH_HOST'],
  ['X_BEARER_TOKEN', 'TWITTER_BEARER_TOKEN'], ['GITFLIC_TOKEN', 'GITFLIC_API'],
  ['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_KEY', 'SUPABASE_ACCESS_TOKEN'],
  ['VERCEL_TOKEN', 'VERCEL_PROJECT_ID', 'VERCEL_ORG_ID'],
  ['RAILWAY_TOKEN', 'RAILWAY_PROJECT_TOKEN', 'RAILWAY_ACCOUNT_TOKEN', 'RAILWAY_PROJECT_ID'],
  ['GOOGLE_API_KEY', 'GEMINI_API_KEY'], ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_API_BASE'],
  ['REPLICATE_API_TOKEN'], ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID'],
  ['NANOBANANA_API_KEY'], ['FAL_KEY'], ['SUPADATA_API_KEY'], ['APIFY_API_KEY'],
  ['PROXYAPI_KEY'], ['NOTION_API_KEY'], ['AIRTABLE_API_KEY'], ['STRIPE_SECRET_KEY'],
];

const ALIASES = new Map([
  ['GITHUB_TOKEN', ['GH_TOKEN', 'GITHUB_TOKEN_FINE', 'GITHUB_TOKEN_CLASSIC']],
  ['X_BEARER_TOKEN', ['TWITTER_BEARER_TOKEN']],
]);

function owner(admin, user) {
  const id = String(admin || user || '').trim();
  if (!id) return undefined;
  return /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id)) ? id : null;
}

export function sameServiceOwner(env, current, donor) {
  const running = owner(env.ADMIN_ID, env.OWNER_USER_ID);
  const saved = owner(current.get('ADMIN_ID'), current.get('OWNER_USER_ID'));
  const source = owner(donor.get('ADMIN_ID'), donor.get('OWNER_USER_ID'));
  if (!source || running === null || saved === null || (running && saved && running !== saved)) return false;
  return (running ?? saved) === source;
}

async function serviceFile(file, names) {
  let handle;
  try {
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!(await handle.stat()).isFile()) throw new Error('Unexpected service settings file');
    const rows = new Map();
    for (const raw of (await handle.readFile('utf8')).split(/\r?\n/)) {
      const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(raw.trim());
      if (!match || !names.has(match[1])) continue;
      let value = match[2].trim();
      if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1).replace(/\\(["\\])/g, '$1');
      else if (value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1);
      rows.set(match[1], value);
    }
    return rows;
  } catch (err) {
    if (err.code === 'ENOENT') return new Map();
    throw err;
  } finally {
    await handle?.close();
  }
}

/** Return only supplemental service settings. Never import identity or command settings. */
export async function readOwnerServiceDefaults(env = process.env, keys) {
  const id = profile.botId(env);
  if (id === 'default') return {};
  const groups = GROUPS.filter(group => (!keys || group.some(key => keys.includes(key))) &&
    !group.some(key => env[key] !== undefined));
  if (!groups.length) return {};

  const names = new Set(['OWNER_USER_ID', 'ADMIN_ID', ...groups.flat()]);
  const { root } = profile.resolveProfile(env);
  const current = await serviceFile(path.join(root, 'bots', id, '.env'), names).catch(() => null);
  if (!current) return {};
  const missing = groups.filter(group => !group.some(key => current.has(key)));
  const hasOwner = env.ADMIN_ID || env.OWNER_USER_ID || current.get('ADMIN_ID') || current.get('OWNER_USER_ID');
  if (!missing.length || !hasOwner) return {};

  const primary = await serviceFile(path.join(root, 'bots', 'default', '.env'), names).catch(() => new Map());
  const fromPrimary = sameServiceOwner(env, current, primary);
  const shared = await serviceFile(path.join(root, '.env'), names).catch(() => new Map());
  const sharedOwner = owner(shared.get('ADMIN_ID'), shared.get('OWNER_USER_ID'));
  const fromShared = sharedOwner === undefined ? fromPrimary : sameServiceOwner(env, current, shared);
  const values = {};
  for (const group of missing) {
    let source;
    if (fromPrimary && group.some(key => primary.has(key))) source = primary;
    else if (fromShared) source = shared;
    else continue;
    for (const key of group) {
      if (keys && !keys.includes(key)) continue;
      const value = source.get(key) || ALIASES.get(key)?.map(alias => source.get(alias)).find(Boolean);
      if (value) values[key] = value;
    }
  }
  return values;
}
