/**
 * Owner-only provisioning of private Telegram topics. [bot](./bot.mjs) owns UI
 * and authorization; [state](../state.mjs) serializes the registry and intent.
 * [Contract](../../tests/reference/private-topic-sessions-contract.txt).
 */
import { loadState, updateState, NO_STATE_WRITE } from '../state.mjs';
import { singleRequestSignal } from './presentation-api.mjs';
import { primaryProviderSession, topicProviderLabel } from '../sessions/private-topic.mjs';

const settingsKeys = ['has_topics_enabled', 'has_topic_sidebar', 'allows_users_to_create_topics'];
const requestSignal = () => singleRequestSignal(AbortSignal.timeout(15_000));
const sameName = (a, b) => a?.toLowerCase() === b?.toLowerCase();
const byName = (profile, name) => Object.entries(profile.topics).find(([, row]) => sameName(row.name, name));

export function topicName(input) {
  const name = String(input ?? '').trim().normalize('NFC');
  if (!name || Array.from(name).length > 128 || /[\p{Cc}\p{Cf}]/u.test(name.replaceAll('\u200d', ''))) return null;
  return name;
}
export function messageThread(ctx) {
  return (ctx.message || ctx.callbackQuery?.message)?.message_thread_id || 1;
}
export function isOwnerPrivate(ctx) {
  return ctx.chat?.type === 'private' && Number.isSafeInteger(ctx.chat.id) && ctx.chat.id > 0 && ctx.chat.id === ctx.from?.id;
}
function ownerProfile(state, chatId) {
  const profile = state.privateTopics;
  // /start elsewhere can change the bot's default destination independently.
  const ownerChatId = profile ? profile.chatId : Number(state.chatId);
  if (state.privateTopicPilot !== true || ownerChatId !== chatId || Number(state.userId) !== chatId) throw new Error('owner');
  return profile;
}
function write(chatId, change) {
  return updateState(state => {
    const profile = ownerProfile(state, chatId);
    return change(state, profile) === false ? NO_STATE_WRITE : state;
  });
}
async function read(chatId) {
  return ownerProfile((await loadState()).state, chatId);
}
function settingsOf(me) {
  return Object.fromEntries(settingsKeys.map(key => [key, me[key] === true]));
}

export function topicLink(profile, id) {
  const threadId = Number(id);
  const name = profile?.topics?.[threadId]?.name;
  if (!name || !Number.isSafeInteger(threadId) || threadId <= 1 || !/^[A-Za-z0-9_]+$/.test(profile.username || '')) return null;
  return { text: name, url: `https://t.me/${profile.username}/${threadId}` };
}

export function topicLinks(profile, showArchive = false, { showProvider = false, continuation = () => [] } = {}) {
  const rows = [];
  for (const id of Object.keys(profile?.topics || {})) {
    const link = topicLink(profile, id);
    if (link) {
      const binding = profile.topics[id].binding;
      const suffix = ' · ' + topicProviderLabel(binding?.providerId || 'codex', binding?.model);
      const text = showProvider && !link.text.endsWith(suffix) ? link.text + suffix : link.text;
      rows.push([{ ...link, text }]);
      rows.push(...continuation(id).map(button => [button]));
    }
  }
  rows.push([{ text: '🆕 Новая тема', callback_data: 'menu:newtask' }]);
  if (showArchive) rows.push([{ text: 'Архив сессий', callback_data: 'topics:archive' }]);
  if (profile?.request) rows.push([{ text: 'Продолжить создание', callback_data: 'topics:continue' }]);
  return { inline_keyboard: rows };
}

export async function bindPendingTopic(chatId, id, name) {
  if (!Number.isSafeInteger(id) || id <= 1 || !topicName(name)) return false;
  let accepted = false;
  await write(chatId, (_state, p) => {
    if (!p) return false;
    if (p.topics[id]) { accepted = sameName(p.topics[id].name, name); return false; }
    if (!p.pending || !sameName(p.pending.name, name) || byName(p, name)) return false;
    const { binding, familyId } = p.pending;
    p.topics[id] = { name: p.pending.name, ...(binding ? { binding } : {}), ...(familyId ? { familyId } : {}) };
    if (p.pending.primary) { p.topics[id].primary = true; p.primaryThreadId = id; }
    delete p.pending;
    accepted = true;
  });
  return accepted;
}

async function createOne(api, chatId, name, primary) {
  const reserved = await write(chatId, (_state, p) => {
    if (byName(p, name)) return false;
    if (p.pending) throw new Error('uncertain');
    const binding = primary ? p.request?.primaryBinding : p.request?.binding;
    const familyId = !primary && p.request?.familyId;
    p.pending = { name, primary, ...(binding ? { binding } : {}), ...(familyId ? { familyId } : {}) };
  });
  if (byName(reserved.privateTopics, name)) return;
  let topic;
  try {
    topic = await api.createForumTopic(chatId, name, {}, requestSignal());
  } catch (error) {
    // A returned Bot API 4xx is a definite rejection. A lost HTTP response may
    // already have created a topic. Reconcile its service message or explicit bind.
    if (error.error_code >= 400 && error.error_code < 500) {
      await write(chatId, (_state, p) => {
        if (p.pending?.name !== name) return false;
        delete p.pending;
      });
      throw new Error('api_' + error.error_code);
    }
    throw new Error('uncertain');
  }
  if (!await bindPendingTopic(chatId, topic.message_thread_id, name)) throw new Error('uncertain');
}

/** One bot has one owner. Serialize UI retries independently of state file IO. */
export function createTopicManager(api) {
  let busy = false;
  return async function provision(chatId, primaryName, newName, { binding, familyId } = {}) {
    if (busy) throw new Error('busy');
    busy = true;
    try {
      let p = await read(chatId);
      if (newName) {
        if (!topicName(newName) || (!p?.primaryThreadId && (!topicName(primaryName) || sameName(primaryName, newName)))) throw new Error('names');
        if (p?.request && !sameName(p.request.name, newName)) throw new Error('incomplete');
        if (p && !p.request && byName(p, newName)) return p;
        const me = await api.getMe(requestSignal());
        if (!/^[A-Za-z0-9_]+$/.test(me.username || '')) throw new Error('username');
        await write(chatId, (state, current) => {
          const next = current || (state.privateTopics = { chatId, username: me.username, before: settingsOf(me), topics: {} });
          next.username = me.username;
          if (!next.request) {
            const sourceId = !next.primaryThreadId && binding && primaryProviderSession(state, binding.providerId);
            const primaryBinding = !next.primaryThreadId && binding && (sourceId || binding.providerId !== 'codex')
              ? { ...binding, ...(sourceId ? {sessionId:sourceId} : {}) } : null;
            next.request = { primaryName: next.primaryThreadId ? null : primaryName, name: newName,
              ...(binding ? { binding } : {}), ...(primaryBinding ? { primaryBinding } : {}), ...(familyId ? { familyId } : {}) };
          }
        });
      }
      p = await read(chatId);
      if (!p?.request) return p;
      if (p.pending) throw new Error('uncertain');
      // Bot API 10.5; the installed grammY version exposes new methods via raw.
      await api.raw.setMySettings({ has_topics_enabled: true, allows_users_to_create_topics: false, has_topic_sidebar: true }, requestSignal());
      if (!p.primaryThreadId) await createOne(api, chatId, p.request.primaryName, true);
      await createOne(api, chatId, p.request.name, false);
      const saved = await write(chatId, (_state, current) => { delete current.request; });
      return saved.privateTopics;
    } finally { busy = false; }
  };
}

export function creationError(error, pending) {
  if (error.message === 'uncertain') return 'Telegram мог создать тему. Открой её и отправь /topicbind ' +
    (pending?.name || 'название темы') + '. Затем открой /sessions и нажми «Продолжить создание».';
  if (error.message === 'busy') return 'Создаю тему. Открой /sessions через несколько секунд.';
  if (error.message === 'incomplete') return 'Сначала заверши предыдущее создание через /sessions.';
  if (error.message === 'names') return 'Для двух тем нужны разные названия длиной от 1 до 128 символов.';
  const status = Number(error.error_code || /^api_(\d+)$/.exec(error.message)?.[1]);
  return 'Не удалось настроить темы в Telegram' + (status ? ' (код ' + status + ')' : '') + '. Повтори через /sessions.';
}
