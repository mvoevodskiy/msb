/**
 * Callback-ветви расширения в прежнем порядке.
 * Навигация: [Обвязка](../README.md).
 */
import { isClaudeModelChoice } from '../../../shared/claude-models.mjs';
import { normalizePermissionMode } from '../../../shared/permission-modes.mjs';
import { connectionNavigation } from '../../../shared/connection-navigation.mjs';
import { isProviderId, getProvider } from '../providers.mjs';
import { setActive, loadStore, providerDisabled, setProviderEnabled } from '../store.mjs';
import { providerConfigured } from '../env.mjs';
import { buildFallbackMenu, toggleFallback } from '../menu.mjs';
import { setModelFallbacks } from '../store.mjs';
import { buildConnMenu, buildModelMenu, buildAgentMenu, buildEffortMenu, buildPermModeMenu, authPrompt, openaiCompatPrompt, switchedText, modelSwitchedText } from '../menu.mjs';
import { setPendingAuth } from '../auth.mjs';
import { openaiCompatConfigured } from '../openai-compat.mjs';
import { updateBotState } from '../state-update.mjs';
import { syncExtAuthGate, hasClaudeCreds } from '../setup-bypass.mjs';
import { maybeStartIntroduction } from '../../agent/codex-bootstrap.mjs';
import { applyProviderModel, applyProviderEffort } from '../apply-model.mjs';
import { setLocalSshHost, setPendingLocalIp, clearPendingLocalIp } from '../local-ssh.mjs';
import { setPendingSshGrant, clearPendingSshGrant } from '../ssh-allow.mjs';
import { buildLocalSshMenu, localSshPrompt } from '../menu.mjs';
import { ccOnly, readEngine, editOrReply } from './shared.mjs';
import {
  selectCodexNative, ensureAndReport, connectCodexNative,
  selectCursorNative, connectCursorNative,
  selectGrokNative, connectGrokNative,
  cancelActiveNativeLogin,
} from './native-login.mjs';
import { showLocalAwareSshHome, showSshHelp } from './ssh-screen.mjs';
import { writeBotPermissionMode } from './actions.mjs';
import { EXT_MARKER } from './shared.mjs';
import { captureCodexPause, beginClaudePauseSwitch, finishClaudePauseSwitch } from '../codex-pause-switch.mjs';

export async function handleCallback(bot, cq, closedCore = false, pauseCapture) {
  const data = String(cq.data || '');
  const chatId = cq.message?.chat?.id;
  const messageId = cq.message?.message_id;
  const userId = cq.from?.id;
  if (!chatId || !userId) return false;
  const navigation = closedCore ? undefined : connectionNavigation(data, cq.message);
  const connectionEntry = navigation?.entry;
  const connectionMenu = () => buildConnMenu(process.env, undefined, navigation?.back);
  if (!closedCore && !pauseCapture && ['settings:engine:set:cc', 'settings:conn:set:cc', 'ext:conn:set:claude'].includes(data)) {
    try { pauseCapture = { captured: true, intent: await captureCodexPause(bot) }; }
    catch { pauseCapture = { captured: true, error: true }; }
  }

  if (data.startsWith('settings:ssh:')) {
    if (closedCore) return false;
    await bot.api.answerCallbackQuery(cq.id).catch(() => {});
    if (data === 'settings:ssh:help') {
      await showSshHelp(bot, chatId, messageId);
      return true;
    }
    if (data === 'settings:ssh:ip:forever' || data === 'settings:ssh:ip:until') {
      const mode = data.endsWith('forever') ? 'forever' : 'until';
      setPendingSshGrant(userId, { chatId, messageId, mode });
      const hint = mode === 'forever'
        ? 'Пришли IPv4. Он останется открытым, пока его не уберут.'
        : 'Пришли IPv4. Он закроется сам, когда выйдет срок.';
      await editOrReply(bot, chatId, messageId, `${hint}\nВход остаётся пользователем <code>client</code>. <code>root</code> и <code>msb-admin</code> не выдаются.`, {
        inline_keyboard: [[{ text: '« Назад', callback_data: 'settings:ssh' }]],
      });
      return true;
    }
    await editOrReply(bot, chatId, messageId, 'Управление SSH-ключами через это меню пока не подключено. Существующий доступ к серверу не меняется.', { inline_keyboard: [[{ text: '« Назад', callback_data: 'settings:ssh' }]] });
    return true;
  }

  // SSH-экран: показываем статус + кнопку локального IP (иначе на LAN всё красное).
  if (data === 'settings:ssh') {
    await bot.api.answerCallbackQuery(cq.id).catch(() => {});
    clearPendingSshGrant(userId, { chatId });
    await showLocalAwareSshHome(bot, chatId, messageId, { manage: closedCore });
    return true;
  }

  if (data === 'ext:ssh:local') {
    await bot.api.answerCallbackQuery(cq.id).catch(() => {});
    clearPendingLocalIp(userId, { chatId });
    const menu = await buildLocalSshMenu();
    await editOrReply(bot, chatId, messageId, menu.text, menu.keyboard);
    return true;
  }

  if (data === 'ext:ssh:local:edit') {
    await bot.api.answerCallbackQuery(cq.id).catch(() => {});
    setPendingLocalIp(userId, { chatId, messageId });
    const prompt = localSshPrompt();
    await editOrReply(bot, chatId, messageId, prompt.text, prompt.keyboard);
    return true;
  }

  if (data === 'ext:ssh:local:clear') {
    await bot.api.answerCallbackQuery(cq.id).catch(() => {});
    await setLocalSshHost('');
    const menu = await buildLocalSshMenu();
    await editOrReply(
      bot,
      chatId,
      messageId,
      `✔ Локальный SSH IP сброшен.\n\n${menu.text}`,
      menu.keyboard,
    );
    return true;
  }

  // Разделители в совмещённом меню.
  if (data === 'ext:conn:noop') {
    await bot.api.answerCallbackQuery(cq.id).catch(() => {});
    return true;
  }

  if (closedCore && ['settings:auth:openrouter', 'settings:conn:set:openrouter', 'settings:engine:set:oc', 'settings:engine:set:cc', 'settings:conn:set:cc', 'settings:auth:switch-sub', 'settings:auth:help'].includes(data)) {
    if (data !== 'settings:auth:help' && data !== 'settings:auth:switch-sub') {
      await setActive('claude');
      await syncExtAuthGate();
    }
    return false;
  }

  if (data.startsWith('ext:conn:on:') || data.startsWith('ext:conn:off:')) {
    const enabling = data.startsWith('ext:conn:on:');
    const id = data.slice(enabling ? 'ext:conn:on:'.length : 'ext:conn:off:'.length);
    if (id !== 'openclaw' && !isProviderId(id)) return false;
    await bot.api.answerCallbackQuery(cq.id).catch(() => {});
    await setProviderEnabled(id, enabling);
    if (enabling && id !== 'openclaw') {
      await setActive(id);
      await syncExtAuthGate();
    }
    const menu = await connectionMenu();
    await editOrReply(bot, chatId, messageId, menu.text, menu.keyboard);
    return true;
  }

  if (data === 'settings:engine:set:oc') {
    if (providerDisabled(await loadStore(), 'openclaw')) {
      await bot.api.answerCallbackQuery(cq.id).catch(() => {});
      const menu = await connectionMenu();
      await editOrReply(bot, chatId, messageId, 'OpenClaw выключен. Включи его в этом списке.', menu.keyboard);
      return true;
    }
    await bot.api.answerCallbackQuery(cq.id).catch(() => {});
    await editOrReply(bot, chatId, messageId,
      'Это подключение в текущем ядре не реализовано. Выбранный движок и сессия сохранены.',
      { inline_keyboard: [[{ text: '« Назад', callback_data: connectionEntry ?? 'settings:auth' }]] });
    return true;
  }
  if (data === 'settings:auth:openrouter' || data === 'settings:conn:set:openrouter') {
    await bot.api.answerCallbackQuery(cq.id).catch(() => {});
    if (await openaiCompatConfigured()) {
      cq.data = 'ext:conn:set:openai';
      return handleCallback(bot, cq, closedCore);
    }
    const prompt = openaiCompatPrompt('key', {}, connectionEntry);
    setPendingAuth(userId, 'openai', chatId, { step: 'key', draft: {}, connectionEntry });
    await editOrReply(bot, chatId, messageId, prompt.text, prompt.keyboard);
    return true;
  }
  if (['settings:engine:set:cc', 'settings:conn:set:cc'].includes(data)) {
    if (await providerConfigured(getProvider('claude'))) {
      await updateBotState((state) => {
        if (state.engine !== 'oc') return null;
        state.engine = 'cc';
        return state;
      });
    }
    cq.data = 'ext:conn:set:claude';
    return handleCallback(bot, cq, closedCore, pauseCapture);
  }
  if (data === 'settings:auth:help') {
    cq.data = 'setup:help';
    return false;
  }

  // Один список подключений. На движке OpenClaw этот экран не подменяем.
  if (data === 'settings:auth' || data === 'settings:conn' || data === 'ext:conn') {
    if (ccOnly()) return false;
    if ((await readEngine()) === 'oc') return false;
    const menu = await connectionMenu();
    await bot.api.answerCallbackQuery(cq.id).catch(() => {});
    await editOrReply(bot, chatId, messageId, menu.text, menu.keyboard);
    return true;
  }

  if (data.startsWith('ext:conn:set:')) {
    const id = data.slice('ext:conn:set:'.length);
    if (!isProviderId(id)) return false;
    if (providerDisabled(await loadStore(), id)) {
      await bot.api.answerCallbackQuery(cq.id).catch(() => {});
      const menu = await connectionMenu();
      await editOrReply(bot, chatId, messageId, 'Это подключение выключено. Сначала включи его.', menu.keyboard);
      return true;
    }
    if (ccOnly() && id !== 'claude') {
      await bot.api.answerCallbackQuery(cq.id).catch(() => {});
      await editOrReply(bot, chatId, messageId, 'Этот бот зафиксирован на Claude Code (JARVIS_CC_ONLY).', undefined);
      return true;
    }
    const p = getProvider(id);
    await bot.api.answerCallbackQuery(cq.id).catch(() => {});

    const introContext = { userId, threadId: cq.message?.message_thread_id };
    if (id === 'codex') {
      await selectCodexNative(bot, chatId, messageId, navigation, introContext);
      return true;
    }
    if (id === 'cursor') {
      const { hasNativeCursorAuth } = await import('../cursor-auth.mjs');
      if (!(await providerConfigured(p))) {
        await connectCursorNative(bot, chatId, messageId, navigation, introContext);
        return true;
      }
      if (await hasNativeCursorAuth()) {
        await selectCursorNative(bot, chatId, messageId, navigation, introContext);
        return true;
      }
      // Остался только CURSOR_API_KEY — обычный setActive ниже.
    }
    if (id === 'grok') {
      const { hasNativeGrokAuth } = await import('../grok-auth.mjs');
      if (!(await providerConfigured(p))) {
        await connectGrokNative(bot, chatId, messageId, navigation, introContext);
        return true;
      }
      if (await hasNativeGrokAuth()) {
        await selectGrokNative(bot, chatId, messageId, navigation, introContext);
        return true;
      }
    }

    if (!(await providerConfigured(p))) {
      if (p.authViaStock) {
        cq.data = 'settings:auth:switch-sub';
        return false;
      }
      const prompt = authPrompt(id, connectionEntry);
      setPendingAuth(userId, id, chatId, { connectionEntry });
      await editOrReply(bot, chatId, messageId, prompt.text, prompt.keyboard);
      return true;
    }
    if (id !== 'claude' && !p.noCli) {
      const ok = await ensureAndReport(bot, chatId, messageId, id);
      if (!ok) return true;
    }
    if (id === 'claude' && pauseCapture?.error) {
      const menu = await connectionMenu();
      await editOrReply(bot, chatId, messageId, 'Не удалось проверить паузу. Попробуй ещё раз.', menu.keyboard);
      return true;
    }
    const pauseIntent = id === 'claude' ? pauseCapture?.intent : null;
    if (pauseIntent && !await hasClaudeCreds()) {
      const menu = await connectionMenu();
      await editOrReply(bot, chatId, messageId, 'Claude ещё не подключён. Пауза сохранена.', menu.keyboard);
      return true;
    }
    if (pauseIntent && !await beginClaudePauseSwitch(pauseIntent)) {
      const menu = await connectionMenu();
      await editOrReply(bot, chatId, messageId, 'Пауза или движок изменились. Попробуй ещё раз.', menu.keyboard);
      return true;
    }
    if (!pauseIntent) await setActive(id);
    const synced = pauseIntent
      ? await syncExtAuthGate(process.env, undefined, { pauseSwitch: pauseIntent })
      : await syncExtAuthGate();
    if (pauseIntent && synced.reason === 'pause-switch-need-claude-setup') {
      const menu = await connectionMenu();
      await editOrReply(bot, chatId, messageId, 'Claude ещё не подключён. Пауза сохранена.', menu.keyboard);
      return true;
    }
    if (pauseIntent && !synced.selected) return true;
    const wake = id === 'claude' ? await finishClaudePauseSwitch(bot, pauseIntent) : { ok: true };
    if (wake.superseded) return true;
    const menu = await connectionMenu();
    if (wake.notReady) {
      await editOrReply(bot, chatId, messageId, 'Claude ещё не подключён. Пауза сохранена.', menu.keyboard);
      return true;
    }
    const warning = wake.stale ? '\n\nПауза изменилась во время переключения; сохранил новую метку.'
      : !wake.ok ? '\n\nНе удалось подтвердить снятие паузы. Повтори выбор Claude.' : '';
    if (id === 'claude') {
      const { projectLocations } = await import('../../projects/paths.mjs');
      const { bootstrapWorkspaceReady } = await import('../../agent/bootstrap-workspace.mjs');
      const { hasOrdinaryConversation } = await import('../../agent/codex-bootstrap.mjs');
      const wsReady = await bootstrapWorkspaceReady(projectLocations(process.env).workspace).catch(() => true);
      if (!wsReady) {
        await updateBotState((s) => {
          if (!hasOrdinaryConversation(s) && s.engine !== 'oc') s.claudeIntroPending = true;
          return s;
        }).catch(() => {});
      }
    }
    await editOrReply(bot, chatId, messageId, `${switchedText(id)}${warning}\n\n${menu.text}`, menu.keyboard);
    await maybeStartIntroduction(bot, { chatId, ...introContext });
    console.error(`${EXT_MARKER} active provider → ${id}`);
    return true;
  }

  if (data.startsWith('ext:auth:cancel:')) {
    const id = data.slice('ext:auth:cancel:'.length);
    if (!isProviderId(id)) return false;
    const cancelled = cancelActiveNativeLogin(chatId, id, 'user');
    await bot.api
      .answerCallbackQuery(cq.id, { text: cancelled ? 'Вход отменён' : 'Активного входа нет' })
      .catch(() => {});
    return true;
  }

  if (data.startsWith('ext:auth:')) {
    const id = data.slice('ext:auth:'.length);
    if (!isProviderId(id) || getProvider(id)?.authViaStock) return false;
    await bot.api.answerCallbackQuery(cq.id).catch(() => {});

    const introContext = { userId, threadId: cq.message?.message_thread_id };
    if (id === 'codex') {
      // Перелогин / первый вход — без запроса секрета в чат.
      await connectCodexNative(bot, chatId, messageId, navigation, introContext);
      return true;
    }
    if (id === 'cursor') {
      await connectCursorNative(bot, chatId, messageId, navigation, introContext);
      return true;
    }
    if (id === 'grok') {
      await connectGrokNative(bot, chatId, messageId, navigation, introContext);
      return true;
    }

    const prompt = authPrompt(id, connectionEntry);
    setPendingAuth(userId, id, chatId, { connectionEntry });
    await editOrReply(bot, chatId, messageId, prompt.text, prompt.keyboard);
    return true;
  }

  // «🧠 Агент» / глубина / режим — не показывать Claude, если активен другой провайдер.
  if (
    data === 'menu:agent' ||
    data === 'settings:effort' ||
    data.startsWith('settings:effort:') ||
    data.startsWith('ext:effort:') ||
    data === 'settings:permmode' ||
    data.startsWith('settings:permmode:') ||
    data.startsWith('ext:permmode:')
  ) {
    if (ccOnly()) return false;
    if ((await readEngine()) === 'oc') return false;
    const store = await loadStore();
    if (!store.active || store.active === 'claude') return false;

    await bot.api.answerCallbackQuery(cq.id).catch(() => {});

    if (data === 'menu:agent') {
      const menu = await buildAgentMenu();
      if (!menu) return false;
      await editOrReply(bot, chatId, messageId, menu.text, menu.keyboard);
      return true;
    }

    if (data === 'settings:effort' || (data.startsWith('settings:effort:') && !data.startsWith('settings:effort:set:'))) {
      const menu = await buildEffortMenu();
      await editOrReply(bot, chatId, messageId, menu.text, menu.keyboard);
      return true;
    }

    if (data.startsWith('ext:effort:set:') || data.startsWith('settings:effort:set:')) {
      const effort = data.startsWith('ext:effort:set:')
        ? data.slice('ext:effort:set:'.length)
        : data.slice('settings:effort:set:'.length);
      const applied = await applyProviderEffort(store.active, effort);
      const agent = await buildAgentMenu(
        process.env,
        undefined,
        applied.ok ? `✔ Глубина: <b>${effort}</b>.` : `❌ ${applied.error}`,
      );
      await editOrReply(bot, chatId, messageId, agent.text, agent.keyboard);
      return true;
    }

    if (data === 'settings:permmode') {
      const menu = await buildPermModeMenu();
      if (!menu) return false;
      await editOrReply(bot, chatId, messageId, menu.text, menu.keyboard);
      return true;
    }

    if (data.startsWith('ext:permmode:set:') || data.startsWith('settings:permmode:set:')) {
      const mode = data.startsWith('ext:permmode:set:')
        ? data.slice('ext:permmode:set:'.length)
        : data.slice('settings:permmode:set:'.length);
      const next = normalizePermissionMode(mode);
      await writeBotPermissionMode(next);
      const notice = store.active === 'codex' ? `✔ Настройка режима сохранена: <b>${next}</b>. Права Codex не менялись.` : `✔ Режим: <b>${next}</b>.`;
      const agent = await buildAgentMenu(process.env, undefined, notice);
      await editOrReply(bot, chatId, messageId, agent.text, agent.keyboard);
      return true;
    }

    return false;
  }

  // «🧠 Модель»: для Cursor/Codex/Qwen/OpenAI — свой список, не Claude Opus/Sonnet.
  if (data === 'settings:model' || data.startsWith('settings:model:') || data.startsWith('ext:model:')) {
    if (ccOnly()) return false;
    if ((await readEngine()) === 'oc') return false;
    const store = await loadStore();
    if (!store.active || store.active === 'claude') return false;

    await bot.api.answerCallbackQuery(cq.id).catch(() => {});

    if (data === 'ext:model:custom:openai' && store.active === 'openai') {
      setPendingAuth(userId, 'openai', chatId, { step: 'model-only', draft: {} });
      await editOrReply(
        bot,
        chatId,
        messageId,
        '🌐 <b>Своя модель</b>\n\nПришли имя модели одним сообщением — как его ждёт endpoint.\n\nОтмена: « Назад.',
        { inline_keyboard: [[{ text: '« Назад', callback_data: 'settings:model' }]] },
      );
      return true;
    }

    if (data === 'ext:model:fb' || data.startsWith('ext:model:fb:')) {
      let menu = await buildFallbackMenu();
      if (!menu) return false;
      if (data === 'ext:model:fb:clear') {
        await setModelFallbacks(menu.providerId, []);
        menu = await buildFallbackMenu();
      } else if (data.startsWith('ext:model:fb:t:')) {
        const picked = menu.models[Number(data.slice('ext:model:fb:t:'.length))];
        if (picked) {
          await setModelFallbacks(menu.providerId, toggleFallback(menu.order, picked.id));
          menu = await buildFallbackMenu();
        }
      }
      await editOrReply(bot, chatId, messageId, menu.text, menu.keyboard);
      return true;
    }

    const isSet = data.startsWith('ext:model:set:') || data.startsWith('settings:model:set:');
    if (!isSet) {
      // Любой экран версий/каталога Claude → наш список моделей провайдера.
      const menu = await buildModelMenu();
      if (!menu) return false;
      await editOrReply(bot, chatId, messageId, menu.text, menu.keyboard);
      return true;
    }

    const modelId = data.startsWith('ext:model:set:')
      ? data.slice('ext:model:set:'.length)
      : data.slice('settings:model:set:'.length);
    // Не даём штатным алиасам Claude (opus/sonnet/…) записаться как модель Codex/Cursor.
    if (isClaudeModelChoice(modelId)) {
      const menu = await buildModelMenu();
      await editOrReply(
        bot,
        chatId,
        messageId,
        `Это модель Claude, а сейчас активен другой провайдер.\n\n${menu.text}`,
        menu.keyboard,
      );
      return true;
    }

    const applied = await applyProviderModel(store.active, modelId);
    const menu = await buildModelMenu();
    if (!applied.ok) {
      await editOrReply(
        bot,
        chatId,
        messageId,
        `❌ Не сменил модель: ${applied.error}\n\n${menu?.text || ''}`,
        menu?.keyboard,
      );
      return true;
    }
    await editOrReply(
      bot,
      chatId,
      messageId,
      `${modelSwitchedText(store.active, modelId)}\n\n${menu.text}`,
      menu.keyboard,
    );
    console.error(`${EXT_MARKER} model → ${store.active}:${modelId}`);
    return true;
  }

  return false;
}
