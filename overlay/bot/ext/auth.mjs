/**
 * Provider-input ownership, read by [text admission](./integration/text-input.mjs).
 * Originating chat and private topic are checked before expiry; an expired entry remains available
 * to consume its late reply instead of forwarding a secret to the model.
 * [Checks](./tests/input-scope.test.mjs).
 */
import { INPUT_TTL_MS } from '../shared/input-notices.mjs';

const pending = new Map();
const pendingKey = (userId, threadId) => threadId ? `${Number(userId)}:${threadId}` : Number(userId);

export function setPendingAuth(userId, providerId, chatId, extra = {}) {
  pending.set(pendingKey(userId, extra.threadId), {
    providerId,
    chatId: Number(chatId),
    at: Date.now(),
    step: extra.step || 'key',
    draft: extra.draft && typeof extra.draft === 'object' ? { ...extra.draft } : {},
    ...(extra.connectionEntry && { connectionEntry: extra.connectionEntry }),
  });
}

export function clearPendingAuth(userId, { chatId, threadId } = {}) {
  const key = pendingKey(userId, threadId);
  const row = pending.get(key);
  if (chatId !== undefined && row?.chatId !== Number(chatId)) return false;
  return pending.delete(key);
}

export function getPendingAuth(userId, { chatId, threadId, includeExpired = false } = {}) {
  const key = pendingKey(userId, threadId);
  const row = pending.get(key);
  if (!row || (chatId !== undefined && row.chatId !== Number(chatId))) return null;
  if (Date.now() - row.at > INPUT_TTL_MS) {
    if (includeExpired) return { ...row, expired: true };
    pending.delete(key);
    return null;
  }
  return row;
}
