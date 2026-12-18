/**
 * Проверка CLI и native login Codex/Cursor/Grok; вход — callback меню, выход — статус и инструкция.
 * Codex: [auth-wire](../auth-wire.mjs); Cursor: [cursor-auth](../cursor-auth.mjs);
 * Grok: [grok-auth](../grok-auth.mjs). Проверки: [device login](../tests/codex-device-login.test.mjs),
 * [native-auth](../tests/native-auth-login.test.mjs).
 * Навигация: [Обвязка](../README.md).
 */
import { getProvider } from '../providers.mjs';
import fs from 'node:fs/promises';
import { buildConnMenu, switchedText, codexLoginGuide, cursorLoginGuide, grokLoginGuide } from '../menu.mjs';
import { ensureProviderCli, enrichPath } from '../ensure-cli.mjs';
import { captureCodexLogin, startCodexDeviceLogin, waitCodexNativeAuth, codexLoginStatus } from '../auth-wire.mjs';
import {
  hasNativeCursorAuth, clearNativeCursorAuth, cursorLoginStatus,
  startCursorBrowserLogin, waitCursorNativeAuth,
} from '../cursor-auth.mjs';
import {
  hasNativeGrokAuth, clearNativeGrokAuth, grokLoginStatus,
  startGrokDeviceLogin, waitGrokNativeAuth,
} from '../grok-auth.mjs';
import { syncExtAuthGate } from '../setup-bypass.mjs';
import { maybeStartIntroduction } from '../../agent/codex-bootstrap.mjs';
import { setActive } from '../store.mjs';
import { codexHome, hasNativeCodexAuth } from '../codex-native.mjs';
import { ensureCodexStableTransport } from '../codex-transport.mjs';
import { editOrReply } from './shared.mjs';
import { EXT_MARKER } from './shared.mjs';

async function prepareCodexRuntime(profile) {
  if (profile.profileDir !== codexHome(profile.home)) return;
  try {
    const tr = await ensureCodexStableTransport(profile.home, profile.env);
    if (tr.changed) {
      console.error(`${EXT_MARKER} codex transport → ${tr.providerId}`);
    }
  } catch (err) {
    console.error(`${EXT_MARKER} codex transport ensure failed:`, err?.message || err);
  }
}

async function activateCodex(profile, activateCli = false) {
  const outcome = await syncExtAuthGate(process.env, undefined, {
    activateCli, verifiedCodexProfile: profile.profileDir,
  });
  if (!outcome.selected) return false;
  await prepareCodexRuntime(profile);
  return true;
}

function rejectCodexSelection(bot, chatId, messageId, navigation) {
  return editOrReply(bot, chatId, messageId, 'Codex CLI не подтвердил вход. Выбранный движок и сессия сохранены.',
    { inline_keyboard: [[{ text: '🔐 Вход', callback_data: 'ext:auth:codex' }], [{ text: '« Назад', callback_data: navigation?.entry ?? 'settings:auth' }]] });
}

async function showCodexSelection(bot, chatId, messageId, navigation) {
  const menu = await buildConnMenu(process.env, undefined, navigation?.back);
  await editOrReply(bot, chatId, messageId, switchedText('codex') + '\n\n' + menu.text, menu.keyboard);
}

export async function selectCodexNative(bot, chatId, messageId, navigation, introContext = {}) {
  if (!await ensureAndReport(bot, chatId, messageId, 'codex')) return false;
  const profile = await captureCodexLogin().catch(() => null);
  if (!profile || !(await codexLoginStatus(profile.env, profile.home)).ok || !await activateCodex(profile, true)) {
    await rejectCodexSelection(bot, chatId, messageId, navigation);
    return false;
  }
  await showCodexSelection(bot, chatId, messageId, navigation);
  await maybeStartIntroduction(bot, { chatId, ...introContext });
  return true;
}

export async function ensureAndReport(bot, chatId, messageId, providerId) {
  const p = getProvider(providerId);
  await editOrReply(
    bot,
    chatId,
    messageId,
    `⏳ Проверяю CLI для ${p?.title || providerId}…`,
    undefined,
  );
  process.env.PATH = enrichPath(process.env);
  const res = await ensureProviderCli(providerId, { env: process.env });
  if (!res.ok) {
    await editOrReply(
      bot,
      chatId,
      messageId,
      `❌ CLI для ${p?.title || providerId} не готов.\n\n${res.error || 'неизвестная ошибка'}\n\nМожно поставить вручную и снова выбрать провайдера в «🔌 Подключение».`,
      undefined,
    );
    return false;
  }
  if (res.installed) {
    await bot.api
      .sendMessage(chatId, `✔ CLI установлен: <code>${res.bin}</code>`, { parse_mode: 'HTML' })
      .catch(() => {});
  }
  return true;
}

export async function connectCodexNative(bot, chatId, messageId, navigation, introContext = {}) {
  const okCli = await ensureAndReport(bot, chatId, messageId, 'codex');
  if (!okCli) return false;

  const profile = await captureCodexLogin().catch(() => null);
  if (!profile) {
    await rejectCodexSelection(bot, chatId, messageId, navigation);
    return false;
  }
  if (await hasNativeCodexAuth(profile.home, profile.profileDir)) {
    const status = await codexLoginStatus(profile.env, profile.home);
    if (status.ok) {
      if (!await activateCodex(profile)) {
        await rejectCodexSelection(bot, chatId, messageId, navigation);
        return false;
      }
      await showCodexSelection(bot, chatId, messageId, navigation);
      await maybeStartIntroduction(bot, { chatId, ...introContext });
      console.error(`${EXT_MARKER} active provider → codex (native auth)`);
      return true;
    }
  }

  await editOrReply(bot, chatId, messageId, '⏳ Запускаю штатный вход Codex (device code)…', undefined);

  let started;
  try {
    if (profile.env.CODEX_HOME) await fs.mkdir(profile.profileDir, { recursive: true, mode: 0o700 });
    started = startCodexDeviceLogin(profile.env, profile.home);
  } catch (error) {
    started = { ok: false, error: error.message };
  }
  if (!started.ok) {
    await editOrReply(
      bot,
      chatId,
      null,
      `❌ Не удалось начать вход Codex.\n${started.error}\n\nДвижок не переключаю.`,
      undefined,
    );
    return false;
  }

  // Дать CLI напечатать URL/код. Проверять вход только в исходном профиле.
  let guideSent = false;
  let guideSending = false;
  const sendCompleteGuide = async () => {
    if (guideSent || guideSending) return;
    const info = started.extract?.() || {};
    if (!info.url || !info.code) return;
    guideSending = true;
    try {
      await bot.api.sendMessage(chatId, codexLoginGuide(info), { parse_mode: 'HTML' });
      guideSent = true;
    } catch {
      // Leave it eligible for retry while the same device login is pending.
    } finally {
      guideSending = false;
    }
  };
  const guideTimer = setInterval(() => { void sendCompleteGuide(); }, 1000);
  await new Promise((r) => setTimeout(r, 1500));
  await sendCompleteGuide();
  if (!guideSent && !guideSending) {
    const info = started.extract?.() || {};
    if (!info.url && !info.code) {
      await bot.api
        .sendMessage(chatId, codexLoginGuide(), { parse_mode: 'HTML' })
        .catch(() => {});
    }
  }

  const waited = await waitCodexNativeAuth({ env: profile.env, home: profile.home, timeoutMs: 300_000 });
  clearInterval(guideTimer);
  try {
    started.child?.kill('SIGTERM');
  } catch {
    /* ignore */
  }

  if (!waited.ok || !(await hasNativeCodexAuth(profile.home, profile.profileDir))) {
    await bot.api
      .sendMessage(
        chatId,
        `❌ Вход Codex не подтверждён.\n${waited.error || 'нет auth.json выбранного профиля'}\n\nДвижок не переключаю.`,
      )
      .catch(() => {});
    return false;
  }

  if (!await activateCodex(profile)) {
    await rejectCodexSelection(bot, chatId, messageId, navigation);
    return false;
  }
  const menu = await buildConnMenu(process.env, undefined, navigation?.back);
  await bot.api
    .sendMessage(chatId, `${switchedText('codex')}\n\n${menu.text}`, {
      parse_mode: 'HTML',
      reply_markup: menu.keyboard,
    })
    .catch(() => {});
  await maybeStartIntroduction(bot, { chatId, ...introContext });
  console.error(`${EXT_MARKER} active provider → codex (device login ok)`);
  return true;
}

async function activateExtProvider(providerId, activateCli = false) {
  await setActive(providerId);
  const outcome = await syncExtAuthGate(process.env, undefined, { activateCli });
  if (outcome.reason?.startsWith('bypass:')) return true;
  if (outcome.reason === 'select-cli-engine' || outcome.reason === 'noop') return true;
  return false;
}

function rejectNativeSelection(bot, chatId, messageId, providerId, title, navigation) {
  return editOrReply(
    bot,
    chatId,
    messageId,
    `${title} не подтвердил вход. Выбранный движок и сессия сохранены.`,
    {
      inline_keyboard: [
        [{ text: '🔐 Вход', callback_data: `ext:auth:${providerId}` }],
        [{ text: '« Назад', callback_data: navigation?.entry ?? 'settings:auth' }],
      ],
    },
  );
}

async function showProviderSelection(bot, chatId, messageId, providerId, navigation) {
  const menu = await buildConnMenu(process.env, undefined, navigation?.back);
  await editOrReply(bot, chatId, messageId, `${switchedText(providerId)}\n\n${menu.text}`, menu.keyboard);
}

async function finishNativeLogin(bot, chatId, providerId, navigation) {
  const menu = await buildConnMenu(process.env, undefined, navigation?.back);
  await bot.api
    .sendMessage(chatId, `${switchedText(providerId)}\n\n${menu.text}`, {
      parse_mode: 'HTML',
      reply_markup: menu.keyboard,
    })
    .catch(() => {});
}

const activeNativeLogins = new Map();

function loginKey(chatId, providerId) {
  return `${chatId}:${providerId}`;
}

export function cancelActiveNativeLogin(chatId, providerId, reason = 'user') {
  const entry = activeNativeLogins.get(loginKey(chatId, providerId));
  if (!entry) return false;
  entry.cancelReason = reason;
  clearInterval(entry.guideTimer);
  try {
    entry.controller.abort();
  } catch {
    /* ignore */
  }
  try {
    entry.child?.kill('SIGTERM');
  } catch {
    /* ignore */
  }
  return true;
}

export function waitForActiveNativeLogin(chatId, providerId) {
  return activeNativeLogins.get(loginKey(chatId, providerId))?.done ?? null;
}

/**
 * Общий цикл: CLI печатает URL(/код) → гид в Telegram → фоновый poll native auth.
 * Telegram-обработчик возвращает управление сразу после показа ссылки/кода,
 * чтобы бот оставался отзывчивым на все команды и сообщения.
 * `force` (кнопка «🔐 Вход») сбрасывает протухшие credentials и всегда запускает login.
 * @param {{ requireCode?: boolean, force?: boolean, clearAuth?: () => Promise<unknown>, ensureCli?: boolean, initialGuideDelayMs?: number, guidePollMs?: number }} opts
 */
export async function runNativeLoginFlow(bot, chatId, messageId, {
  providerId, title, startLabel, startLogin, waitAuth, hasAuth, guide,
  requireCode = true, force = false, clearAuth, navigation, introContext = {},
  ensureCli = true, initialGuideDelayMs = 1500, guidePollMs = 1000,
}) {
  if (ensureCli && !await ensureAndReport(bot, chatId, messageId, providerId)) return false;

  if (!force && await hasAuth()) {
    const activated = await activateExtProvider(providerId, true);
    if (!activated) {
      await rejectNativeSelection(bot, chatId, messageId, providerId, title, navigation);
      return false;
    }
    await showProviderSelection(bot, chatId, messageId, providerId, navigation);
    await maybeStartIntroduction(bot, { chatId, ...introContext });
    console.error(`${EXT_MARKER} active provider → ${providerId} (native auth)`);
    return true;
  }

  // Если для этого чата и провайдера уже идёт вход — аккуратно останавливаем прежний.
  cancelActiveNativeLogin(chatId, providerId, 'superseded');

  if (force && clearAuth) {
    await editOrReply(bot, chatId, messageId, `⏳ Сбрасываю прежний вход ${title}…`, undefined);
    try {
      await clearAuth();
    } catch (err) {
      console.error(`${EXT_MARKER} ${providerId} clear auth failed:`, err?.message || err);
    }
  }

  await editOrReply(bot, chatId, messageId, startLabel, undefined);
  let started;
  try {
    started = startLogin();
  } catch (error) {
    started = { ok: false, error: error.message };
  }
  if (!started.ok) {
    await editOrReply(
      bot,
      chatId,
      null,
      `❌ Не удалось начать вход ${title}.\n${started.error}\n\nДвижок не переключаю.`,
      undefined,
    );
    return false;
  }

  const cancelKeyboard = {
    inline_keyboard: [[{ text: '✖ Отменить вход', callback_data: `ext:auth:cancel:${providerId}` }]],
  };

  let guideSent = false;
  let guideSending = false;
  const sendCompleteGuide = async () => {
    if (guideSent || guideSending) return;
    const info = started.extract?.() || {};
    if (!info.url) return;
    if (requireCode && !info.code) return;
    guideSending = true;
    try {
      await bot.api.sendMessage(chatId, guide(info), {
        parse_mode: 'HTML',
        reply_markup: cancelKeyboard,
      });
      guideSent = true;
    } catch {
      /* retry while pending */
    } finally {
      guideSending = false;
    }
  };
  const guideTimer = setInterval(() => { void sendCompleteGuide(); }, guidePollMs);

  const deadline = Date.now() + initialGuideDelayMs;
  while (!guideSent && Date.now() < deadline) {
    await sendCompleteGuide();
    if (guideSent) break;
    await new Promise((r) => setTimeout(r, Math.min(50, Math.max(0, deadline - Date.now()))));
  }
  await sendCompleteGuide();
  if (!guideSent && !guideSending) {
    const info = started.extract?.() || {};
    if (!info.url && !(requireCode && info.code)) {
      await bot.api
        .sendMessage(chatId, guide(), { parse_mode: 'HTML', reply_markup: cancelKeyboard })
        .catch(() => {});
    }
  }

  const controller = new AbortController();
  const key = loginKey(chatId, providerId);
  const entry = {
    controller,
    child: started.child || null,
    guideTimer,
    cancelReason: null,
    done: null,
  };
  activeNativeLogins.set(key, entry);

  entry.done = (async () => {
    try {
      const waited = await waitAuth({ signal: controller.signal });
      if (controller.signal.aborted) {
        if (entry.cancelReason === 'user') {
          await bot.api
            .sendMessage(chatId, `Вход ${title} отменён. Движок не переключаю.`)
            .catch(() => {});
        }
        return false;
      }

      if (!waited?.ok || !(await hasAuth())) {
        await bot.api
          .sendMessage(
            chatId,
            `❌ Вход ${title} не подтверждён.\n${waited?.error || 'нет native credentials'}\n\nДвижок не переключаю.`,
          )
          .catch(() => {});
        return false;
      }

      if (!await activateExtProvider(providerId)) {
        await rejectNativeSelection(bot, chatId, messageId, providerId, title, navigation);
        return false;
      }
      await finishNativeLogin(bot, chatId, providerId, navigation);
      await maybeStartIntroduction(bot, { chatId, ...introContext });
      console.error(`${EXT_MARKER} active provider → ${providerId} (native login ok)`);
      return true;
    } catch (err) {
      console.error(`${EXT_MARKER} ${providerId} background login error:`, err?.message || err);
      if (!controller.signal.aborted) {
        await bot.api
          .sendMessage(
            chatId,
            `❌ Ошибка ожидания входа ${title}.\n${err?.message || String(err)}\n\nДвижок не переключаю.`,
          )
          .catch(() => {});
      }
      return false;
    } finally {
      clearInterval(guideTimer);
      try {
        started.child?.kill('SIGTERM');
      } catch {
        /* ignore */
      }
      if (activeNativeLogins.get(key) === entry) {
        activeNativeLogins.delete(key);
      }
    }
  })();

  return true;
}

export async function selectCursorNative(bot, chatId, messageId, navigation, introContext = {}) {
  if (!await ensureAndReport(bot, chatId, messageId, 'cursor')) return false;
  const status = await cursorLoginStatus();
  if (!status.ok) {
    // Протухший auth.json: сразу повторный вход, а не тупик «не подтвердил».
    return connectCursorNative(bot, chatId, messageId, navigation, introContext);
  }
  if (!await activateExtProvider('cursor', true)) {
    await rejectNativeSelection(bot, chatId, messageId, 'cursor', 'Cursor', navigation);
    return false;
  }
  await showProviderSelection(bot, chatId, messageId, 'cursor', navigation);
  await maybeStartIntroduction(bot, { chatId, ...introContext });
  return true;
}

export async function connectCursorNative(bot, chatId, messageId, navigation, introContext = {}) {
  return runNativeLoginFlow(bot, chatId, messageId, {
    navigation,
    introContext,
    providerId: 'cursor',
    title: 'Cursor',
    startLabel: '⏳ Запускаю штатный вход Cursor (ссылка в браузере)…',
    startLogin: () => startCursorBrowserLogin(),
    waitAuth: ({ signal } = {}) => waitCursorNativeAuth({ timeoutMs: 300_000, signal }),
    hasAuth: async () => (await cursorLoginStatus()).ok,
    guide: cursorLoginGuide,
    requireCode: false,
    force: true,
    clearAuth: () => clearNativeCursorAuth(),
  });
}

export async function selectGrokNative(bot, chatId, messageId, navigation, introContext = {}) {
  if (!await ensureAndReport(bot, chatId, messageId, 'grok')) return false;
  const status = await grokLoginStatus();
  if (!status.ok) {
    return connectGrokNative(bot, chatId, messageId, navigation, introContext);
  }
  if (!await activateExtProvider('grok', true)) {
    await rejectNativeSelection(bot, chatId, messageId, 'grok', 'Grok Build', navigation);
    return false;
  }
  await showProviderSelection(bot, chatId, messageId, 'grok', navigation);
  await maybeStartIntroduction(bot, { chatId, ...introContext });
  return true;
}

export async function connectGrokNative(bot, chatId, messageId, navigation, introContext = {}) {
  return runNativeLoginFlow(bot, chatId, messageId, {
    navigation,
    introContext,
    providerId: 'grok',
    title: 'Grok Build',
    startLabel: '⏳ Запускаю штатный вход Grok Build (device code)…',
    startLogin: () => startGrokDeviceLogin(),
    waitAuth: ({ signal } = {}) => waitGrokNativeAuth({ timeoutMs: 300_000, signal }),
    hasAuth: () => hasNativeGrokAuth(),
    guide: grokLoginGuide,
    requireCode: true,
    force: true,
    clearAuth: () => clearNativeGrokAuth(),
  });
}
