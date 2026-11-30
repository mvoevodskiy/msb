/**
 * Ввод локального IP и ключей: в исходном чате и личной теме, просроченный ввод
 * поглощается до модели. State — auth/local-ssh; [scope](../tests/input-scope.test.mjs),
 * [transport failures](../tests/input-boundary.test.mjs).
 * Навигация: [Обвязка](../README.md).
 */
import profile from '../../shared/profile.cjs';
import { AUTH_INPUT_EXPIRED } from '../../shared/input-notices.mjs';
import { privateMessageThread } from '../../shared/callback-renders.mjs';
import { setActive, setSelectedModel } from '../store.mjs';
import { saveProviderSecret } from '../env.mjs';
import { buildConnMenu, buildModelMenu, openaiCompatPrompt, savedKeyText } from '../menu.mjs';
import { connectionNavigation } from '../../shared/connection-navigation.mjs';
import { getPendingAuth, clearPendingAuth, setPendingAuth } from '../auth.mjs';
import { ensureProviderCli, enrichPath } from '../ensure-cli.mjs';
import { wireProviderAuth } from '../auth-wire.mjs';
import { syncExtAuthGate } from '../setup-bypass.mjs';
import { saveOpenaiCompatConfig, normalizeOpenaiBaseUrl } from '../openai-compat.mjs';
import { setLocalSshHost, getPendingLocalIp, clearPendingLocalIp, isValidLocalSshHost } from '../local-ssh.mjs';
import { buildLocalSshMenu } from '../menu.mjs';
import { EXT_MARKER } from './shared.mjs';

export async function handleLocalSshIpMessage(bot, msg) {
  const userId = msg.from?.id;
  const chatId = msg.chat?.id;
  if (!userId || !chatId) return false;
  const address = { chatId, threadId: privateMessageThread(msg) };
  const pending = getPendingLocalIp(userId, { ...address, includeExpired: true });
  if (!pending) return false;
  try {
    if (pending.expired) {
      clearPendingLocalIp(userId, address);
      await sendInputNotice(bot, address, '⏳ Время на ввод IP истекло (10 мин) — режим ввода сброшен. Начни заново: /settings → 🔌 Подключение.');
      return true;
    }

    const text = (msg.text || '').trim();
    if (!text || text.startsWith('/')) {
      clearPendingLocalIp(userId, address);
      return false;
    }

    clearPendingLocalIp(userId, address);
    if (!isValidLocalSshHost(text)) {
      await sendInputNotice(bot,
        address,
        `Не похоже на IPv4/hostname. Пример: <code>${profile.resolveProfile().lanExample}</code>`,
        { parse_mode: 'HTML' },
      );
      return true;
    }

    await setLocalSshHost(text);
    await bot.api.deleteMessage(chatId, msg.message_id).catch(() => {});
    const menu = await buildLocalSshMenu();
    await sendInputNotice(bot,
      address,
      `✔ Локальный SSH IP: <code>${text}</code>\n\n${menu.text}`,
      { parse_mode: 'HTML', reply_markup: menu.keyboard },
    );
    console.error(`${EXT_MARKER} MSB_LOCAL_SSH_HOST → ${text}`);
  } catch (err) {
    clearPendingLocalIp(userId, address);
    await sendInputNotice(bot, address, `❌ ${String(err.message || err).slice(0, 200)}`);
  }
  return true;
}

export async function handleAuthMessage(bot, msg) {
  const userId = msg.from?.id;
  const chatId = msg.chat?.id;
  if (!userId || !chatId) return false;
  const address = { chatId, threadId: privateMessageThread(msg) };

  // Slash commands cancel forms at this Telegram address and reach the core even when
  // an expired form still owns late ordinary text.
  if (msg.text?.startsWith('/')) {
    clearPendingAuth(userId, address);
    clearPendingLocalIp(userId, address);
    return false;
  }

  if (await handleLocalSshIpMessage(bot, msg)) return true;

  const pending = getPendingAuth(userId, { ...address, includeExpired: true });
  if (!pending) return false;

  // Codex не принимает секрет из Telegram — сбрасываем pending, если вдруг остался.
  if (pending.providerId === 'codex') {
    clearPendingAuth(userId, address);
    await sendInputNotice(bot,
      address,
      'Для Codex секрет в чат не нужен. Открой «🔌 Подключение» → Codex → «Войти» (ChatGPT device code).',
    );
    return true;
  }

  if (pending.expired) {
    clearPendingAuth(userId, address);
    await sendInputNotice(bot, address, AUTH_INPUT_EXPIRED);
    return true;
  }

  const text = (msg.text || '').trim();
  if (!text || text.startsWith('/')) {
    clearPendingAuth(userId, address);
    return false;
  }

  if (pending.providerId === 'openai') {
    return handleOpenaiWizard(bot, msg, pending);
  }

  try {
    await saveProviderSecret(pending.providerId, text);
    clearPendingAuth(userId, address);
    await bot.api.deleteMessage(chatId, msg.message_id).catch(() => {});

    await sendInputNotice(bot, address, '⏳ Сохранил ключ. Ставлю/проверяю CLI и авторизацию…');
    process.env.PATH = enrichPath(process.env);
    const cli = await ensureProviderCli(pending.providerId, { env: process.env });
    if (!cli.ok) {
      await sendInputNotice(bot,
        address,
        `✔ Ключ сохранён, но CLI не готов:\n${cli.error}\n\nПоставь CLI и снова выбери провайдера в «🔌 Подключение».`,
      );
      return true;
    }

    const wired = await wireProviderAuth(pending.providerId, text, process.env);
    if (!wired?.ok) {
      await sendInputNotice(bot,
        address,
        `❌ Авторизация ${pending.providerId} не удалась.\n${wired?.error || 'unknown'}\n\nДвижок не переключаю.`,
      );
      console.error(`${EXT_MARKER} auth wire failed:`, wired?.error);
      return true;
    }
    if (wired?.warn) {
      console.error(`${EXT_MARKER} auth wire warn:`, wired.warn);
    }

    await setActive(pending.providerId);
    await syncExtAuthGate();
    const menu = await buildConnMenu(process.env, undefined, connectionNavigation(pending.connectionEntry)?.back);
    const extra = cli.installed ? `\nCLI: <code>${cli.bin}</code>` : '';
    await sendInputNotice(bot,
      address,
      `${savedKeyText(pending.providerId)}${extra}\n\n${menu.text}`,
      { parse_mode: 'HTML', reply_markup: menu.keyboard },
    );
    console.error(`${EXT_MARKER} saved+wired ${pending.providerId}`);
  } catch (err) {
    clearPendingAuth(userId, address);
    await sendInputNotice(bot, address, `❌ Не сохранил ключ: ${String(err.message || err).slice(0, 200)}`);
  }
  return true;
}

async function handleOpenaiWizard(bot, msg, pending) {
  const userId = msg.from.id;
  const chatId = msg.chat.id;
  const address = { chatId, threadId: privateMessageThread(msg) };
  const text = (msg.text || '').trim();
  const step = pending.step || 'key';
  const draft = { ...(pending.draft || {}) };
  const navigation = connectionNavigation(pending.connectionEntry);

  if (step === 'model-only') {
    try {
      await setSelectedModel('openai', text);
      clearPendingAuth(userId, address);
      await bot.api.deleteMessage(chatId, msg.message_id).catch(() => {});
      const menu = await buildModelMenu();
      await sendInputNotice(bot, address, `✔ Модель: <code>${text}</code>\n\n${menu?.text || ''}`, {
        parse_mode: 'HTML',
        reply_markup: menu?.keyboard,
      });
    } catch (err) {
      clearPendingAuth(userId, address);
      await sendInputNotice(bot, address, `❌ ${String(err.message || err).slice(0, 200)}`);
    }
    return true;
  }

  if (step === 'key') {
    if (text.length < 8 || /\s/.test(text)) {
      await sendInputNotice(bot, address, 'Ключ слишком короткий или содержит пробелы. Пришли ещё раз.');
      return true;
    }
    draft.apiKey = text;
    setPendingAuth(userId, 'openai', chatId, { step: 'url', draft, connectionEntry: navigation?.entry, threadId: address.threadId });
    await bot.api.deleteMessage(chatId, msg.message_id).catch(() => {});
    const prompt = openaiCompatPrompt('url', draft, navigation?.entry);
    await sendInputNotice(bot, address, prompt.text, { parse_mode: 'HTML', reply_markup: prompt.keyboard });
    return true;
  }

  if (step === 'url') {
    try {
      draft.baseUrl = normalizeOpenaiBaseUrl(text);
    } catch (err) {
      await sendInputNotice(bot, address, `❌ ${String(err.message || err).slice(0, 200)}\nПришли URL ещё раз.`);
      return true;
    }
    setPendingAuth(userId, 'openai', chatId, { step: 'model', draft, connectionEntry: navigation?.entry, threadId: address.threadId });
    await bot.api.deleteMessage(chatId, msg.message_id).catch(() => {});
    const prompt = openaiCompatPrompt('model', draft, navigation?.entry);
    await sendInputNotice(bot, address, prompt.text, { parse_mode: 'HTML', reply_markup: prompt.keyboard });
    return true;
  }

  if (step === 'model') {
    try {
      const saved = await saveOpenaiCompatConfig({
        apiKey: draft.apiKey,
        baseUrl: draft.baseUrl,
        model: text,
      });
      clearPendingAuth(userId, address);
      await bot.api.deleteMessage(chatId, msg.message_id).catch(() => {});
      await setActive('openai');
      await syncExtAuthGate();
      const menu = await buildConnMenu(process.env, undefined, navigation?.back);
      await sendInputNotice(
        bot,
        address,
        `✔ OpenAI-совместимый подключён.\n` +
          `URL: <code>${saved.baseUrl}</code>\n` +
          `Модель: <code>${saved.model}</code>\n\n${menu.text}`,
        { parse_mode: 'HTML', reply_markup: menu.keyboard },
      );
      console.error(`${EXT_MARKER} openai-compat ready model=${saved.model}`);
    } catch (err) {
      clearPendingAuth(userId, address);
      await sendInputNotice(bot, address, `❌ Не сохранил: ${String(err.message || err).slice(0, 200)}`);
    }
    return true;
  }

  clearPendingAuth(userId, address);
  return false;
}

/** Notification failure never changes the admission decision for owned input. */
async function sendInputNotice(bot, { chatId, threadId }, text, options) {
  const reply = threadId ? { ...options, message_thread_id: threadId } : options;
  try { return await bot.api.sendMessage(chatId, text, reply); } catch { /* transport only */ }
}
