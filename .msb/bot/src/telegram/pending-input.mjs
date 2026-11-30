/**
 * Core text-form ownership and the old env/Claude deadline; no timers or I/O.
 * [createBot](./bot.mjs) consumes notices before form writes and model admission.
 * Callback starts use set(); env step transitions use advance() to keep the clock.
 * Private payload owns transient env/project and monitor-choice drafts, cleared by set/delete/clear;
 * read() never exposes their value. Voice never reads/consumes this state. Other form kinds have no implied TTL.
 * [Old contract](../../tests/reference/parity-forms-contract.txt),
 * [handler checks](../../tests/menu-handlers.test.mjs).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { INPUT_TTL_MS, AUTH_INPUT_EXPIRED, ENV_INPUT_EXPIRED } from '../../shared/input-notices.mjs';
export { INPUT_TTL_MS };
export const BOOTSTRAP_SERVICE_INPUT = 'bootstrap-service';
const timed = kind => kind === BOOTSTRAP_SERVICE_INPUT || kind === 'auth-token' || kind === 'env-key-name' || kind?.startsWith('env:') || kind?.startsWith('env-comment:');

export class PendingInputs extends Map {
  #startedAt = new Map();
  #payload = new Map();
  #topic = new AsyncLocalStorage();
  constructor({ now = Date.now } = {}) { super(); this.now = now; }
  withTopic(chatId, threadId, fn) {
    return threadId > 1 ? this.#topic.run({ chatId, key: chatId + ':' + threadId }, fn) : fn();
  }
  #key(chatId) {
    const scope = this.#topic.getStore();
    return scope && scope.chatId === chatId ? scope.key : chatId;
  }
  has(chatId) { return super.has(this.#key(chatId)); }
  get(chatId) { return super.get(this.#key(chatId)); }
  set(chatId, kind) {
    chatId = this.#key(chatId);
    this.#startedAt.set(chatId, this.now());
    this.#payload.delete(chatId);
    return super.set(chatId, kind);
  }
  advance(chatId, kind, payload) {
    if (!this.has(chatId)) this.set(chatId, kind);
    chatId = this.#key(chatId);
    if (payload === undefined) this.#payload.delete(chatId); else this.#payload.set(chatId, payload);
    return super.set(chatId, kind);
  }
  payload(chatId) { return this.#payload.get(this.#key(chatId)); }
  delete(chatId) {
    const key = this.#key(chatId);
    this.#startedAt.delete(key); this.#payload.delete(key); return super.delete(key);
  }
  clear() { this.#startedAt.clear(); this.#payload.clear(); super.clear(); }
  read(chatId) {
    const kind = this.get(chatId);
    return { kind, expired: Boolean(timed(kind) && this.now() - this.#startedAt.get(this.#key(chatId)) > INPUT_TTL_MS) };
  }
}

/** Registered commands were already handled; only reached text is checked here. */
export function pendingInputNotice({ kind, expired }, text) {
  if (!timed(kind)) return null;
  const auth = kind === 'auth-token';
  if (expired) return auth ? AUTH_INPUT_EXPIRED : ENV_INPUT_EXPIRED;
  if (text.trimStart().startsWith('/')) return auth
    ? 'Вышел из режима ввода токена — команда не была сохранена. Отправь её ещё раз.'
    : 'Вышел из режима ввода переменной — команда не была сохранена как значение. Отправь её ещё раз.';
  return null;
}
