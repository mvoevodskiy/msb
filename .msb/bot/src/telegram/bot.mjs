import { beginCommandRender, runCallbackScope, trackCallbackTask, callbackTransportSignal, openCallbackRenders, stopCallbackRenders, cancelCallbackRenders, drainCallbackTasks } from '../../shared/callback-renders.mjs';
import {resetCliConversation} from '../sessions/selection.mjs';
import { randomUUID } from 'node:crypto';
/**
 * createBot собирает входящие Telegram события и lifecycle хода; UI не хранит
 * provider session отдельно. Вход: [main](../main.mjs), owner → [auth](./auth.mjs).
 * Текст/voice/вложения и [таймер](../autonomy/legacy-dispatch.mjs) → [inbox](./inbox.mjs) → executeTurn → [agent](../agent/turn.mjs).
 * Владелец ожидающей поправки → [steer action](./steer-action.mjs), голос → [steer voice](./steer-voice.mjs);
 * срок жизни кнопки и гонки → [Telegram steer checks](../../tests/steer-telegram.test.mjs).
 * UI read/delivery lifecycle → [shared callbacks](../../shared/callback-renders.mjs).
 * Кнопки → [router](./router.mjs) → routes/; вид → [screens](./screens.mjs).
 * Карточка после знакомства Codex → [services](./bootstrap-services.mjs).
 * Prepared ninth input → [private journal](../agent/intro-pending.mjs), resume through
 * the same inbox using captured Telegram destination, never a fabricated update.
 * Формы → [dispatcher](./forms.mjs); pending в этом процессе; записи → [state](../state.mjs) / [env](../env/store.mjs).
 * Индикация → [progress](./progress.mjs), итог → [response](./response.mjs).
 * Вложения → [attachments](./attachments.mjs); исходящие файлы → [media-markers](./media-markers.mjs) + [send-media](./send-media.mjs).
 * Owner stop may deliver the frozen [Claude fragment](../agent/claude.mjs) without running response actions.
 * Диагностика CLI добавляется после обработки подлинного текста модели.
 * План/комментарий → [plan actions](./plan-actions.mjs) → тот же inbox; final marker → [plan](./plan.mjs).
 * Лимиты автономки из ответа → [limit markers](./limit-markers.mjs) → [подтверждение](./limit-confirmation.mjs).
 * журнал Пульта → [history](./history.mjs), STT → [voice](./voice.mjs).
 * /cost → [saved spend view](./screens/spend.mjs); saved owner pause gates the model turn.
 * Paused timers retain [pending](../autonomy/legacy-timers.mjs) while the usual status runs;
 * [checks](../../tests/legacy-timer-dispatch.test.mjs) cover the queue, failed promotion and late status.
 * Final [reminder](./reminder-markers.mjs) and [owner pause](./pause-markers.mjs), then installation markers.
 * Private topics, when `privateTopicPilot` is set, map one dialogue topic to one session.
 * General is «Управление»; misplaced ingress is parked and routed by buttons
 * ([topic menu](./topic-menu.mjs), [lobby park](./topic-route.mjs)).
 * Checks: [topic sessions](../../tests/topic-sessions.test.mjs).
 * Model skill markers → [processor](../skills/response-markers.mjs) before plan/delivery/history, never UI metadata.
 * Prepared skills views/chunks → [view delivery](./view-delivery.mjs), context reply retained.
 * Skills command read options/OC loading → [read presentation](./skills-read.mjs), native OC reader is injectable.
 * Проверки: [inbox lifecycle](../../tests/inbox-lifecycle.test.mjs),
 * [polling/stop](../../tests/turn-lifecycle.test.mjs), [forms/menu](../../tests/menu-handlers.test.mjs),
 * [engine sleep ingress/queue](../../tests/engine-sleep.test.mjs),
 * [attachments](../../tests/attachments.test.mjs), [media-markers](../../tests/media-markers.test.mjs).
 */
import { Bot } from 'grammy';
import { contextUsagePercent } from '../agent/context.mjs';
import { applyTopicAttachment, topicProjects } from '../sessions/topic.mjs';
import { decideDelegation, processDelegationMarkers } from '../bots/delegation.mjs';
import { autoContinueSettings, continueAfterTurn, gitSnapshot } from '../agent/post-turn.mjs';
import { projectPath } from '../projects/paths.mjs';
import { resolveProjectDirectory } from '../projects/paths.mjs';
import { compactDecision, messageThread, privateDialogueAddress, sessionTopicName,
  sharedSessionBelongsToTopic, topicRowForAddress, withTopicSession } from '../sessions/topic.mjs';
import { currentTopicState } from '../sessions/topic-continuation.mjs';
import { topicMiddleware } from './topic-menu.mjs';
import { routedTopicInput } from './topic-delivery.mjs';
import { appendTopicTranscript, readTopicTranscriptTail } from './topic-native.mjs';
import { answerDigestTurn, inDigestTopic } from '../digest/ingress.mjs';
import { takeArrivalPrefix, takeThreadPrefix } from '../digest/handoff.mjs';
import { autoRetry } from '@grammyjs/auto-retry';
import { presentationAwareRetry, presentationSignal } from './presentation-api.mjs';
import { handleFormInput } from './forms.mjs';
import { BOOTSTRAP_SERVICE_INPUT, PendingInputs, pendingInputNotice } from './pending-input.mjs';
import { bootstrapServiceOwnsInput, deliverBootstrapServices } from './bootstrap-services.mjs';
import { recognizeVoice, voiceNoteFile, voicePreview, STT_ONBOARDING } from './voice.mjs';
import { prepareQueuedSteerVoice } from './steer-voice.mjs';
import { createSteerAction } from './steer-action.mjs';
import { attachmentStatusText, createAttachmentAlbums, prepareAttachment } from './attachments.mjs';
import { extractMediaMarkers } from './media-markers.mjs';
import { sendMediaQueue } from './send-media.mjs';
import { startTurnProgress } from './progress.mjs';
import { createInbox, isForwarded, retainAdmittedTimerParts } from './inbox.mjs';
import { prepareBatch, batchStatus } from './batch.mjs';
import { createPlanActions } from './plan-actions.mjs';
import { parsePlanResponse } from './plan.mjs';
import { deliverTurnResponse, formatTurnFooter } from './response.mjs';
import { liftInlinePhotos } from './rich-message.mjs';
import { deliverView } from './view-delivery.mjs';
import { processPauseMarkers } from './pause-markers.mjs';
import { processGroupTaskRemovalMarkers, processTaskCancelMarkers } from './task-removal-markers.mjs';
import { prepareTaskRescheduleMarkers, processTaskRescheduleMarkers } from './task-reschedule-markers.mjs';
import { prepareTaskTextMarkers, processTaskTextMarkers, restoreTaskTextLiterals } from './task-text-markers.mjs';
import { prepareLegacyTimerMarkers, processLegacyTimerMarkers, restoreLegacyTimerLiterals } from './legacy-timer-markers.mjs';
import { processTaskControlMarkers } from './task-control-markers.mjs';
import { processTaskInspectionMarkers } from './task-inspection-markers.mjs';
import { processLimitMarkers } from './limit-markers.mjs';
import { processReminderMarkers } from './reminder-markers.mjs';
import { processInstallMarkers } from './install-markers.mjs';
import { stripMcpMarkerPayloads } from '../mcp/response-markers.mjs';
import { registerProjectCommands } from './project-commands.mjs';
import {prepareSkillRead,skillReadOptions} from './skills-read.mjs';
import {readOpenClawSkills as nativeOpenClawSkills} from '../skills/openclaw.mjs';
import { beginTurnHistory } from './history.mjs';
import { runAgentTurn, batchProvider } from '../agent/turn.mjs';
import { codexBootstrapScope, introductionGreeting, introProvider, maybeStartIntroduction, needsCodexIntroduction } from '../agent/codex-bootstrap.mjs';
import { createIntroPendingJournal } from '../agent/intro-pending.mjs';
import { introductionPendingCurrent } from '../agent/intro-pending-scope.mjs';
import { compactSession } from '../agent/compact.mjs';
import { trySessionOperation } from '../agent/session-operation.mjs';
import { hasAgentConnection, loadState, NO_STATE_WRITE, updateState } from '../state.mjs';
import { addTask, tryParseScheduleMessage } from '../autonomy/store.mjs';
import { admitLegacyTimerRuns } from '../autonomy/legacy-dispatch.mjs';
import { cancelPendingLegacyTimerRuns, deferClaimedLegacyTimerRuns } from '../autonomy/legacy-timers.mjs';
import { adminGuard, hasCodexSetup, isAdmin, isSetupMode } from './auth.mjs';
import { adminClaim, claimPending } from './admin-claim.mjs';
import { HELP_CC, HELP_OC, commandsForEngine } from './commands.mjs';
import { handleCallback } from './router.mjs';
import { costScreen, hubScreen, monitorScreen, setupScreen, settingsScreen } from './screens.mjs';
import { SPEND_PAUSED } from '../billing/owner-spend.mjs';
import { createEngineSleep } from '../engines/sleep.mjs';
import { installUpdateHook } from '../providers/integration/update-hook.mjs';

/**
 * @param {ReturnType<import('../config.mjs').readConfig>} cfg
 */
export function createBot(cfg, { bot = new Bot(cfg.botToken), runTurn = runAgentTurn, readOpenClawSkills = nativeOpenClawSkills, now = Date.now, restart = () => setTimeout(() => process.exit(0), 600) } = {}) {
  bot.api.config.use(presentationAwareRetry(autoRetry()));

  /** Active turns outlive the polling handler; keep ownership until delivery finishes. */
  const running = new Map();
  const introJournal = createIntroPendingJournal();
  // Records already owned by the current in-process turn or queued recovery.
  const introOwned = new Set();
  let introRecovery;
  // Includes completed deliveries whose journal is still flushing after chat unlock.
  const unfinished = new Set();
  /** @type {Map<number, string>} */
  const pending = new PendingInputs({ now });
  const engineSleep = createEngineSleep({ bot, pending, now, onWake: () => recoverIntroAfterWake() });
  bot[Symbol.for('msb.engineSleep')] = engineSleep;

  // Every supported agent input enters one worker; commands/forms remain immediate.
  const inbox = createInbox({
    canRun: () => !stopping && running.size === 0,
    status: showInboxStatus,
    cancel: cancelInboxEntry,
    run: (entry) => {
      const turn = { controller: new AbortController(), completed: false, done: null,
        threadId: (entry.ctx.message || entry.ctx.callbackQuery?.message)?.message_thread_id || 1, steer: null };
      running.set(entry.ctx.chat.id, turn); unfinished.add(turn);
      let introReleased = false;
      const releaseIntro = () => {
        const id = entry.recovery?.id || turn.pendingId;
        if (id && !introReleased) { introOwned.delete(id); introReleased = true; }
      };
      const cancelled = () => stopping || turn.controller.signal.aborted;
      // Register the turn before the asynchronous sleep check: /stop and
      // shutdown must be able to cancel it before a model process starts.
      turn.done = (async () => {
        if (entry.compact) {
          if (stopping || turn.controller.signal.aborted) return;
          const release = trySessionOperation();
          if (!release) {
            await showInboxStatus(entry, '⏳ Сейчас идёт фоновый ход — повтори /compact, когда освобожусь.').catch(() => {});
            return;
          }
          await executeCompact(entry.ctx, turn, release, { entry, telegramTopic: entry.telegramTopic });
          return;
        }
        let blockedByCodexSleep = false;
        const blocked = await engineSleep.queued(entry, () => { blockedByCodexSleep = true; });
        if (cancelled()) {
          if (!blocked && !entry.recovered) await cancelInboxEntry(entry).catch(() => {});
          return;
        }
        const runs = entry.legacyParts?.flatMap(part => part.legacyRun ? [part.legacyRun] : []);
        let admitted;
        // The spend flag may have changed while this timer waited in the inbox.
        // Preserve only timer occurrences; ordinary text keeps the paused reply.
        if ((!blocked || blockedByCodexSleep) && runs?.length && (await loadState()).state.costPaused) {
          admitted = await admitLegacyTimerRuns(runs, turn.controller.signal, { blocked, blockedByCodexSleep, deferForCost: true, now, timezone: cfg.timezone }).catch(error => {
            if (!cancelled()) console.error('[msb/bot] legacy admission failed:', error.code || error.name);
            return new Set();
          });
          if (cancelled()) { await cancelInboxEntry(entry).catch(() => {}); return; }
          if (admitted?.deferredByCost) { entry.forceSpendPaused = true; admitted = undefined; }
        }
        if (!entry.forceSpendPaused && admitted === undefined && runs?.length && (!blocked || runs.some(run => !run.timer.legacyPendingRun))) {
          admitted = await admitLegacyTimerRuns(runs, turn.controller.signal, { blocked, blockedByCodexSleep, now, timezone: cfg.timezone }).catch(error => {
            if (!cancelled()) console.error('[msb/bot] legacy admission failed:', error.code || error.name);
            return new Set();
          });
          if (cancelled()) {
            if (!blocked) await cancelInboxEntry(entry).catch(() => {});
            return;
          }
          if (admitted?.deferredByCost) { entry.forceSpendPaused = true; admitted = undefined; }
        }
        if (blocked) {
          if (entry.recovery?.id) {
            releaseIntro();
            const observedStop = stopEpoch;
            const asleep = await engineSleep.sleeping();
            if (!asleep && !cancelled() && observedStop === stopEpoch) {
              await recoverIntroAfterWake(() => !cancelled() && observedStop === stopEpoch).catch(() => {});
            }
          }
          return;
        }
        if (runs?.length && !entry.forceSpendPaused) {
          if (admitted === false) {
            if (!await engineSleep.queued(entry)) await cancelInboxEntry(entry, true);
            return;
          }
          if (!retainAdmittedTimerParts(entry, admitted)) {
            await cancelInboxEntry(entry, true);
            return;
          }
          entry.admittedLegacyRuns = [...admitted];
        }
        return executeTurn(entry.ctx, entry.text || '', turn, entry.voice, entry);
      })()
        .catch(() => console.error('[msb/bot] turn delivery failed'))
        .finally(() => {
          turn.completed = true;
          if (running.get(entry.ctx.chat.id) === turn) running.delete(entry.ctx.chat.id);
          const hadSteering = Boolean(turn.steer);
          turn.steer = null;
          if (hadSteering) refreshSteerButtons();
          unfinished.delete(turn);
          releaseIntro();
        });
      return turn.done;
    },
  });
  const albums = createAttachmentAlbums({
    onReady: (entry) => {
      if (stopping) return;
      entry.ready = undefined;
      inbox.push(entry);
    },
  });
  function getSteerTurn(chatId, threadId) {
    const turn = running.get(chatId);
    return turn && !turn.completed && turn.threadId === threadId ? turn : null;
  }
  function refreshSteerButtons() {
    for (const { entry } of inbox.steerEntries()) {
      entry.steerOffer = null;
      if (!entry.steerUnknown) showInboxStatus(entry, '⏳ в очереди').catch(() => {});
    }
  }
  function showInboxStatus(entry, text) {
    const revision = entry.statusRevision = (entry.statusRevision || 0) + 1;
    entry.presentation = (entry.presentation || Promise.resolve()).catch(() => {}).then(async () => {
      if (entry.cancelled && text !== 'Моя остановочка ✋🏽⛔️') return;
      if (text.startsWith('📥 Собираю') && revision !== entry.statusRevision) return;
      const ctx = entry.ctx, thread = (ctx.message || ctx.callbackQuery?.message)?.message_thread_id;
      const candidate = text === '⏳ в очереди' && !inbox.steerBusy
        ? inbox.steerCandidates().find(row => row.entry === entry) : null;
      const turn = candidate && getSteerTurn(ctx.chat.id, thread || 1);
      const canSteer = Boolean(turn?.steer?.active && !turn.controller.signal.aborted);
      if (!canSteer) entry.steerOffer = null;
      else if (!entry.steerOffer || entry.steerOffer.turn !== turn || entry.steerOffer.handle !== turn.steer ||
          entry.steerOffer.candidateToken !== candidate.token) {
        entry.steerOffer = { token: randomUUID().replaceAll('-', ''), candidateToken: candidate.token, turn, handle: turn.steer };
      }
      const reply_markup = { inline_keyboard: canSteer ? [[{ text: 'Учесть сейчас', callback_data: `steer:${entry.steerOffer.token}` }]] : [] };
      if (entry.status) await ctx.api.editMessageText(ctx.chat.id, entry.status.message_id, text, { reply_markup }, presentationSignal(AbortSignal.timeout(15_000)));
      else entry.status = await ctx.reply(text, { ...(thread && thread !== 1 ? { message_thread_id: thread } : {}), reply_markup }, presentationSignal(AbortSignal.timeout(15_000)));
    });
    return entry.presentation;
  }

  async function cancelInboxEntry(entry, merged = false) {
    await entry.presentation?.catch(() => {});
    if (entry.status) {
      if (merged) await entry.ctx.api.deleteMessage(entry.ctx.chat.id, entry.status.message_id, presentationSignal(AbortSignal.timeout(15_000))).catch(() => {});
      else await showInboxStatus(entry, 'Моя остановочка ✋🏽⛔️');
    }
  }

  let stopping = false;
  let stopEpoch = 0;
  let legacyCancellations = 0;
  let legacyCancellationFailed = false;
  const steerAction = createSteerAction({ inbox, getActive: getSteerTurn, adminId: cfg.adminId,
    prepareVoice: (entry, signal) => prepareQueuedSteerVoice(entry, cfg.botToken, signal),
    voiceNotConfigured: entry => {
      const ctx = entry.ctx, thread = ctx.message?.message_thread_id;
      return ctx.reply(STT_ONBOARDING.text, { reply_markup: STT_ONBOARDING.reply_markup,
        ...(thread && thread !== 1 ? { message_thread_id: thread } : {}) });
    },
    present: showInboxStatus, refresh: refreshSteerButtons });
  bot[Symbol.for('msb.scheduledTurns')] = {
    reserve({ chatId, userId, text, legacyRun }) {
      const destination = Number(chatId);
      if (stopping || legacyCancellations || (legacyRun?.timer.legacyPendingRun && legacyCancellationFailed) || !Number.isSafeInteger(destination) || !destination ||
          !isAdmin({ from: { id: userId } }, cfg.adminId)) return null;
      const ctx = {
        chat: { id: destination }, api: bot.api,
        reply: (...args) => bot.api.sendMessage(destination, ...args),
      };
      return inbox.reserveScheduled({ ctx, text, legacyRun });
    },
    get pending() { return inbox.hasScheduled; },
    get stopEpoch() { return stopEpoch; },
  };
  const plan = createPlanActions({ enqueue: (ctx, text) => {
    if (!stopping) inbox.push({ ctx, text, voice: false });
  } });
  const startPolling = bot.start.bind(bot);
  bot.start = async (...args) => {
    stopping = false; openCallbackRenders(bot); inbox.open();
    await recoverIntroPending().catch(() => console.error('[msb/bot] introduction recovery unavailable'));
    let pendingIntro = null;
    await updateState(s => {
      if (!s.pendingIntroAfterRestart) return NO_STATE_WRITE;
      pendingIntro = s.pendingIntroAfterRestart;
      delete s.pendingIntroAfterRestart;
      return s;
    }).catch(() => {});
    if (pendingIntro) {
      await maybeStartIntroduction(bot, pendingIntro).catch(() => {});
    }
    return startPolling(...args);
  };
  const stopPolling = bot.stop.bind(bot);
  bot.stop = async () => {
    stopping = true;
    pending.clear();
    albums.clear();
    stopCallbackRenders(bot);
    const turns = [...unfinished];
    const drainInbox = inbox.shutdown();
    for (const turn of turns) if (!turn.completed) turn.controller.abort();
    try { await stopPolling(); }
    finally { await Promise.allSettled([...turns.map((turn) => turn.done), drainInbox, drainCallbackTasks(bot)]); }
  };

  bot.use(adminClaim(cfg));
  bot.use(adminGuard(() => cfg.adminId, { claimPending: () => claimPending(cfg) }));
  bot.use(async (ctx, next) => {
    const updateId = ctx.update?.update_id;
    if (Number.isSafeInteger(updateId)) {
      const records = await introJournal.list().catch(() => []);
      if (records.some(record => record.updateId === updateId || record.sourceUpdateIds?.includes(updateId))) return;
    }
    return next();
  });
  bot.use(engineSleep.middleware);
  bot[Symbol.for('msb.openClawSkillsReader')]=readOpenClawSkills;
  bot[Symbol.for('msb.cancelPendingInput')] = (chatId) => pending.delete(chatId);
  bot.use(async (ctx, next) => {
    if (/^\/(?:start|settings|stop)(?:@[\w_]+)?(?:\s|$)/.test(ctx.message?.text || '')) cancelCallbackRenders(bot, ctx.chat?.id);
    if (/^\/start(?:@[\w_]+)?(?:\s|$)/.test(ctx.message?.text || '')) pending.delete(ctx.chat?.id);
    return next();
  });
  const topicHooks = { admit: null };
  bot.use(topicMiddleware(bot.api, pending, topicHooks));

  bot.command('start', async (ctx) => {
    const state = await updateState((s, { exists }) => {
      // Old Q1 initializes xhigh only when the profile file is absent.
      const newProfile = !exists;
      s.chatId = ctx.chat.id;
      s.userId = ctx.from?.id;
      s.ownerUsername = ctx.from?.username || null;
      if (newProfile && s.ccEffort === undefined) s.ccEffort = 'xhigh';
      if (s.dailySpendLimit === undefined) s.dailySpendLimit = 10;
      if (s.timezone === undefined) s.timezone = cfg.timezone;
      return s;
    });
    if (isSetupMode(state)) {
      const view = setupScreen({ codexAvailable: hasCodexSetup(bot) });
      await ctx.reply(view.text, { parse_mode: 'HTML', reply_markup: view.keyboard });
      return;
    }
    const scope = codexBootstrapScope(ctx.chat.id, ctx.from?.id, ctx.message?.message_thread_id);
    if (await needsCodexIntroduction(state, scope)) {
      await ctx.reply(introductionGreeting());
      return;
    }
    const view = hubScreen();
    await ctx.reply(view.text, { reply_markup: view.keyboard });
    if (state.codexServiceSetup?.scope === scope && scope && !running.has(ctx.chat.id)) {
      await deliverBootstrapServices(ctx);
    }
  });

  bot.command('help', async (ctx) => {
    const { state } = await loadState();
    await ctx.reply(state.engine === 'oc' ? HELP_OC : HELP_CC, { parse_mode: 'HTML' });
  });

  bot.command('claude', async (ctx) => {
    await ctx.reply(`<b>Режим Claude</b> — что доступно в этом режиме:\n\n${HELP_CC}`, {
      parse_mode: 'HTML',
    });
  });

  bot.command('openclaw', async (ctx) => {
    if (process.env.JARVIS_CC_ONLY === '1') {
      await ctx.reply(
        'Этот бот работает только с 👾 Claude Code.\nOpenClaw: /settings → ⚙️ Движки → ➕ OpenClaw.',
      );
      return;
    }
    await ctx.reply(`<b>Режим OpenClaw</b> — что доступно в этом режиме:\n\n${HELP_OC}`, {
      parse_mode: 'HTML',
    });
  });

  bot.command('settings', async (ctx) => {
    const { state } = await loadState();
    const view = settingsScreen(state);
    await ctx.reply(view.text, { parse_mode: 'HTML', reply_markup: view.keyboard });
  });

  bot.command('pult', async (ctx) => {
    try {
      const { buildPultCommandKeyboard } = await import('../pult/client.mjs');
      const view = await buildPultCommandKeyboard();
      await ctx.reply(view.text, { parse_mode: 'HTML', reply_markup: view.keyboard });
    } catch (err) {
      await ctx.reply(
        `Пульт недоступен: ${err.message}\n\nВключи в /settings → Системные → Пульт (нужен пароль).`,
      );
    }
  });

  bot.command('monitor', async (ctx) => {
    const view = await monitorScreen();
    await ctx.reply(view.text, { parse_mode: 'HTML', reply_markup: view.keyboard });
  });
  bot.command('digest', async (ctx) => {
    const { buildDigestText, deliverDigest } = await import('../monitor/digest.mjs');
    const dig = await buildDigestText();
    await deliverDigest(dig,
      text => ctx.reply(text, { parse_mode: 'HTML' }),
      file => ctx.replyWithDocument(file));
  });
  bot.command('sources', async (ctx) => {
    const { monitorSourcesScreen } = await import('./screens.mjs');
    const view = await monitorSourcesScreen();
    await ctx.reply(view.text, { parse_mode: 'HTML', reply_markup: view.keyboard });
  });


  function interruptActiveTurns() {
    const turns = [...running.values()].filter(turn => !turn.completed);
    for (const turn of turns) {
      if (!turn.controller.signal.aborted) turn.interruptedByUser = true;
      turn.controller.abort();
    }
    return turns.length > 0;
  }

  bot.command('stop', async (ctx) => {
    const epoch = ++stopEpoch;
    const collecting = albums.clear();
    for (const entry of collecting) {
      entry.cancelled = true;
      cancelInboxEntry(entry).catch(() => {});
    }
    const legacyInFlight = inbox.hasLegacyScheduled;
    const queued = inbox.clear();
    const interrupted = interruptActiveTurns();
    let cancelledLegacy = 0;
    let legacyWarning = '';
    legacyCancellations++;
    try {
      cancelledLegacy = await cancelPendingLegacyTimerRuns(legacyInFlight);
      if (stopEpoch === epoch) legacyCancellationFailed = false;
    } catch {
      if (stopEpoch === epoch) legacyCancellationFailed = true;
      legacyWarning = '\nНе удалось сохранить остановку таймеров. Повтори /stop.';
      console.error('[msb/bot] legacy timer cancellation unavailable');
    }
    finally { legacyCancellations--; }
    try {
      const records = await introJournal.list();
      const activeIds = new Set([...running.values()].filter(turn => turn.interruptedByUser)
        .map(turn => turn.pendingId).filter(Boolean));
      for (const record of records) {
        if (record.status === 'prepared' || activeIds.has(record.id)) await introJournal.cancelId(record.id);
      }
    } catch { console.error('[msb/bot] introduction cancellation unavailable'); }
    if (interrupted || queued || collecting.length || cancelledLegacy) {
      await ctx.reply('Моя остановочка ✋🏽⛔️' + legacyWarning);
    } else {
      await ctx.reply(legacyWarning ? legacyWarning.trim() : 'Нечего останавливать 🤷');
    }
  });

  bot.command('newtask', async (ctx) => {
    const state=await resetCliConversation();
    await ctx.reply(state.engine==='oc'?'Новая сессия. Пиши задачу.':'🆕 Новая сессия. Предыдущий контекст сброшен.');
  });

  bot.command('clear', async (ctx) => {
    const bootstrapScope = codexBootstrapScope(ctx.chat.id, ctx.from?.id, ctx.message?.message_thread_id);
    const state=await resetCliConversation(process.env, { bootstrapScope });
    await ctx.reply(state.engine==='oc'?'Начата новая беседа. Файлы и native-история сохранены.':'🧹 Контекст сброшен. Начинаем с чистого листа.');
  });

  bot.command('compact', async (ctx) => {
    const chatId = ctx.chat.id;
    if (stopping) return;
    const { state } = await loadState();
    const telegramTopic = privateDialogueAddress(state, ctx);
    if (telegramTopic && (running.size || inbox.size)) {
      inbox.push({ ctx, telegramTopic, compact: true, text: '', voice: false });
      return;
    }
    if (running.size || inbox.size) {
      await ctx.reply('Уже работаю над предыдущим сообщением. /stop — прервать.');
      return;
    }
    const release = trySessionOperation();
    if (!release) {
      await ctx.reply('⏳ Сейчас идёт фоновый ход — повтори /compact, когда освобожусь.');
      return;
    }
    const turn = { controller: new AbortController(), completed: false, done: null, compacting: true };
    running.set(chatId, turn);
    unfinished.add(turn);
    turn.done = executeCompact(ctx, turn, release, { telegramTopic }).catch((err) => {
      console.error('[msb/bot] compact delivery failed:', err.message);
    }).finally(() => unfinished.delete(turn));
  });

  bot.command('undo', async (ctx) => {
    await ctx.reply('Автоматическая отмена правок через /undo пока не подключена. Опиши агенту, какую правку нужно вернуть.');
  });

  bot.command('sessions', async (ctx) => {
    const { sessionsScreen } = await import('./screens.mjs');
    const { state } = await loadState();
    const view = await sessionsScreen(state,process.env,0,{fromMenu:false});
    await ctx.reply(view.text, { parse_mode: 'HTML', reply_markup: view.keyboard,
      ...(view.disablePreview?{link_preview_options:{is_disabled:true}}:{}) });
  });

  // /verify [команда | off]: per-project check after each turn (auto-continue on failure).
  bot.command('verify', async (ctx) => {
    const { state } = await loadState();
    const address = privateDialogueAddress(state, ctx);
    const options = address ? { message_thread_id: address.threadId } : {};
    const row = address ? topicRowForAddress(state, address) : null;
    const project = row ? row.project ?? undefined : state.activeProject;
    if (!project) { await ctx.reply('Сначала выбери проект: проверка задаётся для проекта.', options); return; }
    const arg = String(ctx.match || '').trim();
    if (arg) {
      await updateState(current => {
        const all = { ...(current.projectSettings || {}) };
        const own = { ...(all[project] || {}) };
        if (/^(off|выкл|нет)$/i.test(arg)) delete own.verify; else own.verify = arg.slice(0, 500);
        if (Object.keys(own).length) all[project] = own; else delete all[project];
        current.projectSettings = all;
        return current;
      });
    }
    const now = autoContinueSettings((await loadState()).state, project);
    await ctx.reply(['Проект ' + project + ': проверка после хода — ' + (now.verify || 'не задана') + '.',
      'Автопродолжение при провале или обрыве: до ' + now.max + ' раз, с остановкой при отсутствии прогресса.',
      'Задать: /verify команда · выключить: /verify off.'].join('\n'), options);
  });

  // /attach [имя | -имя]: a topic can work with several projects (primary + attached).
  bot.command('attach', async (ctx) => {
    const { state } = await loadState();
    const address = privateDialogueAddress(state, ctx);
    const options = address ? { message_thread_id: address.threadId } : {};
    if (!address || !topicRowForAddress(state, address)) {
      await ctx.reply('Подключать проекты можно в теме беседы.', options);
      return;
    }
    const arg = String(ctx.match || '').trim();
    if (arg) {
      const detach = arg.startsWith('-');
      const name = arg.replace(/^[-+]/, '').trim();
      if (!detach) {
        try { await resolveProjectDirectory(name); }
        catch { await ctx.reply('Проект «' + name + '» не найден.', options); return; }
      }
      await updateState(current => applyTopicAttachment(current, address.threadId, name, !detach) ? current : NO_STATE_WRITE);
    }
    const row = topicRowForAddress((await loadState()).state, address);
    const list = topicProjects(row);
    await ctx.reply(['Проекты темы:', '• ' + (list[0] || 'workspace') + ' (основной)', ...list.slice(1).map(item => '• ' + item),
      '', 'Добавить: /attach имя · убрать: /attach -имя. После изменения набора агент начнёт новую сессию с концом переписки темы.'].join('\n'), options);
  });

  registerProjectCommands(bot,pending);

  bot.command('skills', (ctx) => {
    const scope=beginCommandRender(bot,ctx.message);
    const task=runCallbackScope(scope,async()=>{
      const {skillsScreen}=await import('./screens.mjs');
      const {state}=await loadState();if(!scope.isCurrent())return;
      if(!await prepareSkillRead(bot,state,{chatId:ctx.chat.id,signal:scope.signal}))return;
      const view=await skillsScreen(state,process.env,skillReadOptions(bot,scope.signal));
      await deliverView(view,{scope,reply:part=>scope.render(()=>ctx.reply(part.text,{parse_mode:'HTML',reply_markup:part.keyboard},callbackTransportSignal(scope)))});
    }).catch(()=>{if(!scope.signal.aborted)console.error('[msb/bot] skills read failed');});
    trackCallbackTask(bot,task);
  });

  bot.command('status', async (ctx) => {
    const { state } = await loadState();
    const { statusScreen } = await import('./screens.mjs');
    const view = await statusScreen(state, cfg);
    await ctx.reply(view.text, { parse_mode: 'HTML' });
  });

  bot.command('cost', async (ctx) => {
    const { state } = await loadState();
    await ctx.reply(costScreen(state, now()).text, { parse_mode: 'HTML' });
  });

  bot.command('autostatus', async (ctx) => {
    if (running.has(ctx.chat.id)) {
      await ctx.reply('⏳ Сейчас идёт ход — повтори /autostatus, когда освобожусь.');
      return;
    }
    const { autonomyHistoryScreen } = await import('./screens.mjs');
    const view = await autonomyHistoryScreen({ limit: ctx.match, menu: false });
    for (let i = 0; i < view.pages.length; i++) {
      await ctx.reply(view.pages[i], {
        parse_mode: 'HTML',
        ...(i === view.pages.length - 1 ? { reply_markup: view.keyboard } : {}),
      });
    }
  });

  bot.command('autoactions', async (ctx) => {
    const { autonomyTasksScreen } = await import('./screens.mjs');
    const view = await autonomyTasksScreen(
      undefined,
      Boolean(bot[Symbol.for('msb.savedCodexPrompt')]),
      Boolean(bot[Symbol.for('msb.savedCursorPrompt')]),
    );
    await ctx.reply(view.text, { parse_mode: 'HTML', reply_markup: view.keyboard });
  });

  bot.command('connect', async (ctx) => {
    await ctx.reply(
      'VS Code туннель: скажи агенту поднять code-server/tunnel или открой /settings → Системные → SSH. Эта команда сама туннель не запускает.',
    );
  });

  bot.command('recovery', async (ctx) => {
    await ctx.reply(
      'Аварийный доступ: используй существующее SSH-подключение или консоль хостера. Меню SSH — /settings → Системные → SSH.',
    );
  });

  bot.command('feedback', async (ctx) => {
    const text = ctx.match?.trim();
    if (text) {
      await handleFormInput({ kind: 'feedback', ctx, text, pending });
      return;
    }
    pending.set(ctx.chat.id, 'feedback');
    await ctx.reply('Напиши отзыв следующим сообщением — сохраню в workspace/ops/feedback.md.');
  });

  bot.on('callback_query:data', async (ctx) => {
    const decision = /^dlg:(ok|no):([0-9a-f-]{36})$/.exec(ctx.callbackQuery?.data || '');
    if (decision) {
      if (cfg.adminId && ctx.from?.id !== cfg.adminId) { await ctx.answerCallbackQuery().catch(() => {}); return; }
      const row = await decideDelegation(decision[2], decision[1] === 'ok').catch(() => null);
      await ctx.answerCallbackQuery({ text: row ? (decision[1] === 'ok' ? 'Запускаю' : 'Отклонено') : 'Уже решено' }).catch(() => {});
      if (row) await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } }).catch(() => {});
      return;
    }
    await handleCallback({ bot, cfg, pending, ctx, plan, now, steerAction });
  });

  async function acceptText(ctx) {
    const text = ctx.message.text || '';
    const chatId = ctx.chat.id;
    let dialogueTopic = false;
    try { dialogueTopic = Boolean(privateDialogueAddress((await loadState()).state, ctx)); }
    catch { /* ordinary forms stay available when the profile cannot be read */ }
    let entry = dialogueTopic ? { kind: undefined, expired: false } : pending.read(chatId);
    // A project name belongs to the topic that opened the form, not to General.
    if (pending.get(chatId) === 'new-project') {
      const draft = pending.payload(chatId);
      const thread = messageThread(ctx);
      if (draft?.threadId) entry = draft.threadId === thread ? pending.read(chatId) : { kind: undefined, expired: false };
      else if (!dialogueTopic) entry = pending.read(chatId);
    }
    if (entry.kind === BOOTSTRAP_SERVICE_INPUT && !bootstrapServiceOwnsInput(ctx, pending.payload(chatId))) {
      entry.kind = undefined;
    }
    const notice = pendingInputNotice(entry, text);
    if (notice) {
      pending.delete(chatId);
      await ctx.reply(notice, { parse_mode: 'HTML' });
      return;
    }
    if(entry.kind==='new-project' && text.trimStart().startsWith('/')) {pending.delete(chatId);return;}
    if (text.startsWith('/')) return;

    const pend = entry.kind;
    if (await handleFormInput({ kind: pend, ctx, text, pending, cfg, restart })) return;

    if (await plan.consumeComment(ctx, text)) return;

    // Old reply-stop interrupts the current turn, but keeps collectors/FIFO.
    // Env/auth forms above keep priority; timezone input below remains pending.
    if (text.toLowerCase() === 'стоп' && ctx.message.reply_to_message) {
      if (interruptActiveTurns()) await ctx.reply('Моя остановочка ✋🏽⛔️');
      return;
    }
    if (await answerDigestTurn(ctx, text)) return;
    if (pend === 'timezone') {
      const timezone = text.trim();
      try { new Intl.DateTimeFormat('en', { timeZone: timezone }).format(); }
      catch { await ctx.reply('Неизвестный часовой пояс. Например: Europe/Moscow.'); return; }
      pending.delete(chatId);
      await updateState((s) => {
        s.timezone = timezone;
        return s;
      });
      await ctx.reply(`Часовой пояс: <code>${escapeHtml(timezone)}</code>`, { parse_mode: 'HTML' });
      return;
    }
    const { state } = await loadState();
    if (isSetupMode(state)) {
      const view = setupScreen({ codexAvailable: hasCodexSetup(bot) });
      await ctx.reply(view.text, { parse_mode: 'HTML', reply_markup: view.keyboard });
      return;
    }

    const batchInput = isForwarded(ctx.message) || inbox.isCollecting(ctx);
    const scheduled = !batchInput && tryParseScheduleMessage(text);
    if (scheduled) {
      const task = await addTask(scheduled);
      await ctx.reply(
        `Задача сохранена: <b>${escapeHtml(task.title)}</b>\nКаждые ${task.everyHours} ч.`,
        { parse_mode: 'HTML' },
      );
      return;
    }

    // The named OpenClaw runner validates its own native profile.
    if (state.engine !== 'oc' && !hasAgentConnection(process.env, state)) {
      const view = setupScreen({ codexAvailable: hasCodexSetup(bot) });
      await ctx.reply(view.text, { parse_mode: 'HTML', reply_markup: view.keyboard });
      return;
    }

    if (stopping) return;
    const scope = codexBootstrapScope(ctx.chat.id, ctx.from?.id, ctx.message?.message_thread_id);
    const prior = !ctx.message?.reply_to_message && !batchInput
      ? (await introJournal.list().catch(() => [])).find(record =>
        (record.status === 'prepared' || (record.status === 'started' && introOwned.has(record.id))) &&
        record.scope === scope && record.prompt === text)
      : undefined;
    const recovering = await recoverIntroPending().catch(() => {
      console.error('[msb/bot] introduction recovery unavailable'); return new Set();
    });
    if (prior) {
      const still = (await introJournal.list().catch(() => [])).find(record => record.id === prior.id);
      const current = (await loadState()).state;
      if (await introductionPendingCurrent(still || prior, current, process.env) &&
          (recovering?.has(prior.id) || introOwned.has(prior.id) || still?.status === 'prepared')) return;
    }
    const arrival = messageThread(ctx) <= 1 ? await takeArrivalPrefix().catch(() => '') : '';
    const spoken = arrival ? `${arrival}\n\nНовое сообщение:\n${text}` : text;
    inbox.push({ ctx, text: spoken, voice: false });
  }

  async function rememberTopicExchange(ctx, address, userText, assistantText, context) {
    const { threadId: thread } = address;
    const percent = contextUsagePercent(context);
    let decision = 'keep';
    let renamed = '';
    const { state: latest } = await updateState(current => {
      const row = topicRowForAddress(current, address);
      if (!row) return NO_STATE_WRITE;
      decision = compactDecision(Boolean(row.compactOffered), percent);
      if (decision === 'clear') delete row.compactOffered;
      else if (decision === 'offer') row.compactOffered = true;
      if (row.placeholder && userText) {
        const others = Object.values(current.privateTopics.topics).filter(item => item !== row).map(item => item.name);
        renamed = sessionTopicName({ firstPrompt: userText }, others);
        row.name = renamed;
        delete row.placeholder;
      }
      if (decision === 'keep' && !renamed) return NO_STATE_WRITE;
      return current;
    });
    if (!topicRowForAddress(latest, address)) return;
    await appendTopicTranscript(thread, userText, assistantText).catch(error => {
      console.error('[msb/bot] topic transcript failed:', error.message);
    });
    if (renamed) {
      await ctx.api.raw.editForumTopic({ chat_id: ctx.chat.id, message_thread_id: thread, name: renamed }).catch(() => {});
    }
    if (decision === 'offer') {
      await ctx.reply(`Контекст заполнен на ${percent}%. /compact`, { message_thread_id: thread });
    }
  }

  async function executeCompact(ctx, turn, release, { entry, telegramTopic }) {
    const chatId = ctx.chat.id;
    const thread = messageThread(ctx);
    const options = thread > 1 ? { message_thread_id: thread } : {};
    const signal = turn.controller.signal;
    let status, typing;
    let typingBusy = false;
    const typingAbort = new AbortController();
    presentationSignal(typingAbort.signal);
    const stopTyping = () => { clearInterval(typing); typingAbort.abort(); };
    signal.addEventListener('abort', stopTyping, { once: true });
    const edit = async (text, abort = AbortSignal.timeout(15_000)) => {
      const request = presentationSignal(abort);
      if (status?.message_id) {
        try {
          await ctx.api.editMessageText(chatId, status.message_id, text, {}, request);
          return;
        } catch { abort.throwIfAborted(); }
      }
      status = await ctx.reply(text, options, request);
    };
    try {
      await entry?.presentation?.catch(() => {});
      status = entry?.status;
      const { state } = await loadState();
      if (signal.aborted) {
        if (status) await edit('Моя остановочка ✋🏽⛔️');
        return;
      }
      const bound = topicRowForAddress(state, telegramTopic);
      if (telegramTopic && !bound?.sessionId) {
        await edit('Нет активной сессии темы. Напиши что-нибудь сначала.');
        return;
      }
      const compactState = !bound && sharedSessionBelongsToTopic(state)
        ? { ...state, ccSessionId: undefined } : withTopicSession(state, bound);
      if (!compactState.ccSessionId && compactState.engine !== 'oc') {
        await edit(bound ? 'Нет активной сессии темы. Напиши что-нибудь сначала.' : 'Нет активной CC-сессии. Напиши что-нибудь сначала.');
        return;
      }
      await edit('🗜️ Сжимаю контекст...', AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
      if (signal.aborted) { await edit('Моя остановочка ✋🏽⛔️'); return; }
      const tick = () => {
        if (typingBusy || typingAbort.signal.aborted) return;
        typingBusy = true;
        Promise.resolve().then(() => {
          if (!typingAbort.signal.aborted) return ctx.api.sendChatAction(chatId, 'typing', options, typingAbort.signal);
        })
          .catch(() => {}).finally(() => { typingBusy = false; });
      };
      tick();
      typing = setInterval(tick, 4_000);
      typing.unref?.();
      const generation = bound?.generation || 0;
      const isCurrent = async () => {
        const current = (await loadState()).state;
        if (bound) {
          const row = topicRowForAddress(current, telegramTopic);
          return row?.sessionId === compactState.ccSessionId &&
            row.providerId === bound.providerId && row.project === bound.project && (row.generation || 0) === generation;
        }
        return !sharedSessionBelongsToTopic(current) && current.ccSessionId === state.ccSessionId && current.engine === state.engine &&
          current.extAuthBypass === state.extAuthBypass && (current.sessionEpoch || 0) === (state.sessionEpoch || 0);
      };
      const result = await compactSession(compactState, {
        signal, isCurrent, compactProvider: bot[Symbol.for('msb.compactProvider')],
        topic: bound ? { threadId: telegramTopic.threadId, row: bound } : undefined,
      });
      stopTyping();
      if (!signal.aborted) turn.completed = true;
      if (signal.aborted) await edit('Моя остановочка ✋🏽⛔️');
      else if (result.aborted) await edit('Сессия или движок изменились; сжатие не запускалось.');
      else if (result.ok && (result.scheduled || result.compacted === false)) await edit(result.text);
      else if (result.ok) {
        if (bound) await updateState(current => {
          const row = topicRowForAddress(current, telegramTopic);
          if (!row?.compactOffered || row.sessionId !== compactState.ccSessionId || (row.generation || 0) !== generation) return NO_STATE_WRITE;
          delete row.compactOffered;
          return current;
        });
        await edit(await isCurrent() ? '🗜️ Контекст успешно сжат. Жду команду.' : '🗜️ Контекст прежней сессии успешно сжат.');
      } else await edit(`Не получилось сжать: ${result.error || 'действие не подтверждено'}`);
    } catch {
      if (signal.aborted) await edit('Моя остановочка ✋🏽⛔️').catch(() => {});
      else await edit('Не получилось сжать: ошибка запуска.').catch(() => {});
    } finally {
      stopTyping();
      signal.removeEventListener('abort', stopTyping);
      turn.completed = true;
      if (running.get(chatId) === turn) running.delete(chatId);
      release();
      inbox.kick();
    }
  }

  async function executeTurn(ctx, text, turn, voice = false, entry = {}) {
    const chatId = ctx.chat.id;
    const signal = turn.controller.signal;
    const attachmentProvider = entry.items?.find(item => item.batchAttachment)?.attachmentProvider;
    const requireCodex = entry.recovered ? (entry.recovery?.providerId || 'codex') === 'codex' : attachmentProvider === 'codex';
    let status;
    let progress;
    let transcription;
    let transcribed = false;
    const startedAt = performance.now();
    let history, result, outcome = 'error', deliveredText = '', delivered = false;
    let responseReady = false, providerStarted = false, legacyDeferred = false;
    const stopped = async () => {
      outcome = 'aborted';
      const received = turn.interruptedByUser ? result?.assistantReply : null;
      const partial = received && stripMcpMarkerPayloads(received.text).trim();
      if (partial) {
        await deliverTurnResponse(ctx, status?.message_id, partial,
          { elapsedMs: performance.now() - startedAt, context: received.context }, { allowPlan: false })
          .then(() => { deliveredText = partial; delivered = true; }).catch(() => {});
        return;
      }
      if (status) await ctx.api.editMessageText(chatId, status.message_id, 'Моя остановочка ✋🏽⛔️', {}, presentationSignal(AbortSignal.timeout(15_000)))
        .then(() => { deliveredText = 'Моя остановочка ✋🏽⛔️'; delivered = true; }).catch(() => {});
    };
    try {
      if (!voice && !entry.items && !entry.attachment) history = await beginTurnHistory({ input: text });
      const thread = (ctx.message || ctx.callbackQuery?.message)?.message_thread_id;
      try { await entry.presentation; }
      catch {
        if (entry.isAutoTurn && !entry.status) { outcome = 'delivery_error'; return; }
      }
      status = entry.status;
      if (signal.aborted) { await stopped(); return; }
      if (voice) {
        transcription = entry.preparedVoice?.transcription ||
          await ctx.reply('🎙 Расшифровываю...', thread && thread !== 1 ? { message_thread_id: thread } : {});
        if (signal.aborted) { await stopped(); return; }
      }
      const initialText = entry.items
        ? batchStatus(entry)
        : entry.attachment
          ? attachmentStatusText(entry.attachment === 'video' && ctx.message?.video_note ? 'video_note' : entry.attachment)
          : 'Думаю ⏳';
      if (status) {
        try {
          await ctx.api.editMessageText(chatId, status.message_id, initialText,
            { reply_markup: { inline_keyboard: [] } }, presentationSignal(AbortSignal.any([signal, AbortSignal.timeout(15_000)])));
        } catch (error) {
          // The existing queue receipt can still anchor a merged turn if its thinking edit failed.
          if (!entry.mergedText) throw error;
        }
      } else {
        const request = entry.scheduled ? presentationSignal(AbortSignal.any([signal, AbortSignal.timeout(15_000)])) : undefined;
        try {
          status = await ctx.reply(initialText, thread && thread !== 1 ? { message_thread_id: thread } : {}, request);
        } catch (error) {
          if (!entry.isAutoTurn) throw error;
          outcome = 'delivery_error';
          return;
        }
      }
      if (signal.aborted) { await stopped(); return; }
      progress = startTurnProgress(ctx, status.message_id, { signal, preparing: voice || Boolean(entry.items) || Boolean(entry.attachment) });
      if (voice) {
        const recognized = entry.preparedVoice || await recognizeVoice(ctx, cfg.botToken, signal);
        signal.throwIfAborted();
        if (!recognized.previewDone) {
          const preview = voicePreview(recognized.transcript);
          try { await ctx.api.editMessageText(chatId, transcription.message_id, preview.html, { parse_mode: 'HTML' }); }
          catch { if (!signal.aborted) await ctx.api.editMessageText(chatId, transcription.message_id, preview.plain).catch(() => {}); }
        }
        signal.throwIfAborted();
        transcribed = true;
        text = recognized.prompt;
        history = await beginTurnHistory({ input: recognized.transcript.slice(0, 300) });
        progress.beginThinking();
      }
      if (entry.attachment) {
        text = await prepareAttachment(entry, cfg.botToken, signal);
        signal.throwIfAborted();
        history = await beginTurnHistory({ input: text.slice(0, 300) });
        progress.beginThinking();
      }
      if (entry.items) {
        if (attachmentProvider) {
          const current = (await loadState()).state;
          for (const item of entry.items) {
            if (item.batchAttachment && (item.attachmentProvider !== attachmentProvider ||
                await attachmentTarget(current,item.ctx) !== attachmentProvider)) {
              throw Error('Движок сменился. Отправь вложение заново.');
            }
          }
        }
        text = await prepareBatch(entry, cfg.botToken, signal);
        signal.throwIfAborted();
        history = await beginTurnHistory({ input: text });
        progress.beginThinking();
      }
      signal.throwIfAborted();
      const reminderOwner = !entry.isAutoTurn && isAdmin(ctx, cfg.adminId) ? cfg.adminId : 0;
      const codexAvailable = Boolean(bot[Symbol.for('msb.savedCodexPrompt')]);
      const cursorAvailable = Boolean(bot[Symbol.for('msb.savedCursorPrompt')]);
      const checkSavedCodex = codexAvailable ? bot[Symbol.for('msb.savedCodexPromptReady')] : undefined;
      const checkSavedCursor = cursorAvailable ? bot[Symbol.for('msb.savedCursorPromptReady')] : undefined;
      let { state } = await loadState();
      signal.throwIfAborted();
      let turnPrompt = entry.prompt ?? text;
      const carried = await takeThreadPrefix(thread).catch(error => {
        console.error('[msb/bot] digest context:', error.message);
        return '';
      });
      if (carried) turnPrompt = `${carried}\n\nНовое сообщение:\n${turnPrompt}`;
      if (!entry.isAutoTurn && !entry.scheduled) {
        const { admitProjectRouting } = await import('../projects/routing.mjs');
        const admitted = await admitProjectRouting({ bot, state, text: turnPrompt });
        if (!admitted.ok) {
          outcome = 'error';
          const message = '❌ Маршрут: ' + admitted.error;
          await progress.stop();
          if (status) {
            await ctx.api.editMessageText(chatId, status.message_id, message, {}, presentationSignal(AbortSignal.timeout(15_000)))
              .then(() => { deliveredText = message; delivered = true; }).catch(() => {});
          } else {
            await ctx.reply(message).then(() => { deliveredText = message; delivered = true; }).catch(() => {});
          }
          return;
        }
        turnPrompt = admitted.prompt;
        ({ state } = await loadState());
        signal.throwIfAborted();
      }
      // A queued lobby forward stays bound to its confirmed topic even after a reset.
      const placements = [ctx, ...(entry.items ?? []).map(item => item.ctx)].map(routedTopicInput).filter(Boolean);
      const telegramTopic = placements[0]?.address ?? privateDialogueAddress(state, ctx);
      const row = topicRowForAddress(state, telegramTopic);
      if (telegramTopic) {
        if (!row || placements.some(({ address, generation }) => address.chatId !== telegramTopic.chatId ||
            address.threadId !== telegramTopic.threadId || generation !== (row.generation ?? 0))) {
          outcome = 'error';
          await ctx.reply('Тема не привязана к сессии. Открой /sessions в Управлении.',
            { message_thread_id: thread });
          return;
        }
        if (!row.sessionId && row.transcriptPending) {
          const tail = await readTopicTranscriptTail(thread).catch(() => '');
          if (tail) {
            turnPrompt = `Продолжаем прежний диалог. Нативная сессия уже недоступна, ниже сохранённый текст.\n\n${tail}\n\nНовое сообщение:\n${turnPrompt}`;
          }
          await updateState(current => {
            const saved = topicRowForAddress(current, telegramTopic);
            if (!saved?.transcriptPending) return NO_STATE_WRITE;
            delete saved.transcriptPending;
            return current;
          });
        }
      }
      const paused = Boolean(state.costPaused || entry.forceSpendPaused);
      if (paused && entry.admittedLegacyRuns?.length) {
        await deferClaimedLegacyTimerRuns(entry.admittedLegacyRuns, { signal });
        legacyDeferred = true;
      }
      const bootstrapScope = !entry.scheduled && ctx.message && reminderOwner && introProvider(state, process.env) &&
        !row?.sessionId
        ? codexBootstrapScope(chatId, reminderOwner, thread) : undefined;
      const introPending = entry.recovery || (bootstrapScope ? {
        id: randomUUID(), chatId, userId: reminderOwner, threadId: thread > 1 ? thread : null,
        incomingMessageId: ctx.message.message_id, statusId: status.message_id,
        updateId: Number.isSafeInteger(ctx.update?.update_id) && ctx.update.update_id > 0 ? ctx.update.update_id : null,
        sourceUpdateIds: (entry.items ? entry.items.map(item => item.ctx.update?.update_id)
          : entry.sourceUpdateIds || []).filter(value => Number.isSafeInteger(value) && value > 0),
        requireCodex: Boolean(requireCodex),
      } : undefined);
      if (introPending) { turn.pendingId = introPending.id; introOwned.add(introPending.id); }
      if (!paused) providerStarted = true;
      turn.history = history;
      // Post-turn checks and bounded auto-continue ([post-turn](../agent/post-turn.mjs)): owner messages only.
      const checkProject = row ? row.project ?? undefined : state.activeProject;
      const checkCwd = checkProject ? projectPath(checkProject) : null;
      const checks = !paused && !entry.scheduled && !entry.isAutoTurn && !introPending && !bootstrapScope
        ? autoContinueSettings(state, checkProject) : null;
      const gitBefore = checks && checkCwd ? await gitSnapshot(checkCwd).catch(() => null) : null;
      let out = paused ? { ok: false, text: SPEND_PAUSED } : await runTurn({ prompt: turnPrompt, signal,
        ...(telegramTopic ? { telegramTopic } : {}),
        ...(!entry.isAutoTurn && !entry.scheduled ? { onSteerReady: handle => {
          if (running.get(chatId) !== turn || (handle && (turn.completed || signal.aborted))) return;
          turn.steer = handle;
          refreshSteerButtons();
        } } : {}),
        ...(attachmentProvider ? { attachmentProvider } : {}),
        ...(requireCodex ? { requireCodex: true } : {}),
        ...(reminderOwner ? { reminderOwner, checkSavedCodex, checkSavedCursor } : {}),
        ...(bootstrapScope ? { bootstrapScope } : {}),
        ...(introPending ? { introPending } : {}),
        ...(introPending ? { introPendingCancelled: () => Boolean(turn.interruptedByUser) } : {}),
        ...(introPending ? { onIntroPendingClaimed: () => { turn.pendingClaimed = true; },
          onIntroPendingLaunched: () => { turn.pendingLaunched = true; } } : {}),
        ...(entry.isAutoTurn ? { isAutoTurn: true } : {}), onStatus: ev => {
        if (ev.kind === 'provider') history?.provider(ev.providerId);
        progress.onStatus(ev);
      } });
      if (checks && !signal.aborted) {
        out = await continueAfterTurn({ out, cwd: checkCwd, settings: checks, before: gitBefore, signal,
          rerun: prompt => runTurn({ prompt, signal, ...(telegramTopic ? { telegramTopic } : {}),
            onStatus: ev => progress.onStatus(ev) }) }).catch(() => out);
      }
      if (out.error === 'intro_pending_changed' && turn.pendingId) {
        await introJournal.cancelId(turn.pendingId);
        out = { ...out, text: 'Контекст предыдущего запроса изменился. Проверь выбранную беседу и отправь сообщение заново.' };
      } else if (!out.ok && turn.pendingClaimed && !turn.pendingLaunched) {
        out = { ...out, text: String(out.text || 'Не удалось начать запрос.') +
          '\n\nЗапрос сохранён; повторно отправлять его не нужно. Продолжу при следующем сообщении.' };
      }
      result = out.result;
      outcome = paused ? 'blocked' : out.ok ? 'ok' : 'error';
      await progress.stop();
      if (signal.aborted || out.error === 'aborted') { await stopped(); return; }
      if (out.bootstrap || out.terminalNotice || (!out.ok && result?.providerId === 'codex' && result.subtype === 'error_notice')) {
        turn.completed = true;
        responseReady = true;
        const notice = stripMcpMarkerPayloads(out.text);
        await deliverTurnResponse(ctx, status.message_id, notice, {}, { allowPlan: false });
        deliveredText = notice; delivered = true;
        if (out.bootstrapComplete) await deliverBootstrapServices(ctx);
        return;
      }
      const autonomy = {
        ownerId: reminderOwner, rail: out.reminderRail, ok: out.ok, chatId, threadId: thread,
        messageId: (ctx.message || ctx.callbackQuery?.message)?.message_id, openClawProfile: out.openClawProfile,
        timezone: cfg.timezone, now: now(), signal,
        codexAvailable, cursorAvailable, checkSavedCodex, checkSavedCursor,
      };
      const textEdits = prepareTaskTextMarkers(out.modelText ?? out.text);
      const reschedule = prepareTaskRescheduleMarkers(textEdits.text);
      const legacyTimers = prepareLegacyTimerMarkers(reschedule.text);
      const reminders = await processReminderMarkers(legacyTimers.text, autonomy);
      const pausedTasks = await processPauseMarkers(reminders, autonomy, ctx);
      const askedRemoval = await processGroupTaskRemovalMarkers(pausedTasks, autonomy, ctx);
      const inspected = await processTaskInspectionMarkers(askedRemoval, autonomy, ctx);
      const rescheduled = await processTaskRescheduleMarkers(inspected, autonomy, ctx, reschedule.commands);
      const editedTasks = await processTaskTextMarkers(rescheduled, autonomy, textEdits);
      const cancelled = await processTaskCancelMarkers(editedTasks, autonomy, ctx);
      const controlled = await processTaskControlMarkers(cancelled, autonomy);
      const timers = await processLegacyTimerMarkers(controlled, autonomy, ctx, legacyTimers);
      const limitedText = await processLimitMarkers(timers, autonomy, ctx);
      // [ЗАДАЧА ДЛЯ: бот]…[/ЗАДАЧА] → a delegation to another of the owner's bots ([delegation](../bots/delegation.mjs)).
      const actionText = (await processDelegationMarkers(limitedText, {
        origin: { chatId: ctx.chat.id, threadId: telegramTopic?.threadId ?? null },
      }).catch(() => ({ text: limitedText }))).text;
      const installedText = await processInstallMarkers({ ...out, text: actionText }, { signal, readProvider: bot[Symbol.for('msb.mcpProvider')] });
      const planned = parsePlanResponse(installedText);
      const lifted = planned ? { text: installedText, photos: [], overflow: 0 } : liftInlinePhotos(installedText);
      if (lifted.overflow) console.error(`[msb/rich] photo limit: ${lifted.overflow} left outside the message`);
      const media = extractMediaMarkers(lifted.text);
      const replyText = media.text;
      signal.throwIfAborted();
      turn.completed = true;
      responseReady = true;
      const errorDisplay = result?.errorDisplay;
      const before = errorDisplay ? stripMcpMarkerPayloads(errorDisplay.before) : '';
      const after = errorDisplay ? stripMcpMarkerPayloads(errorDisplay.after) : '';
      const restoreText = value => before + restoreLegacyTimerLiterals(restoreTaskTextLiterals(value, textEdits), legacyTimers) + after;
      const telemetry = out.ok || out.partialReply ? {
        elapsedMs: performance.now() - startedAt, costUsd: result?.costUsd,
        context: out.partialReply ? out.partialReply.context : result?.context,
      } : {};
      const plan = parsePlanResponse(replyText);
      const cleanText = restoreText(plan?.cleanText ?? replyText);
      const photoItems = lifted.photos.map((photo) => ({ type: 'photo', path: photo.path, caption: photo.caption || undefined }));
      const textWithoutPhotos = replyText
        .replace(/<figure><img src="tg:\/\/photo\?id=[A-Za-z0-9_-]+">[\s\S]*?<\/figure>/gi, '')
        .replace(/<img src="tg:\/\/photo\?id=[A-Za-z0-9_-]+">/gi, '');
      const mediaOnly = out.ok && !plan && !restoreText(textWithoutPhotos).trim()
        && (media.items.length > 0 || lifted.photos.length > 0);
      if (mediaOnly) {
        let photosInMessage = false;
        let failedPhotos = [];
        if (lifted.photos.length) {
          const rich = await deliverTurnResponse(ctx, status.message_id, replyText, telemetry, {
            restoreText, photos: lifted.photos, cwd: out.cwd, allowPlan: false,
          });
          photosInMessage = rich.photosInMessage === true;
          failedPhotos = rich.failedPhotos || [];
        }
        const queue = photosInMessage ? [...failedPhotos, ...media.items] : [...photoItems, ...media.items];
        const sent = queue.length
          ? await sendMediaQueue(ctx.api, chatId, queue, { threadId: thread, cwd: out.cwd })
          : { sent: photosInMessage ? 1 : 0, failed: 0 };
        if (sent.sent > 0 || photosInMessage) { deliveredText = cleanText; delivered = true; }
        if ((sent.sent > 0 || photosInMessage) && sent.failed === 0 && !photosInMessage) {
          // The attachment is the answer; keep the existing timing/context footer
          // after it without inventing an empty-answer error or a fake text reply.
          const footer = formatTurnFooter(telemetry);
          if (footer) {
            await deliverTurnResponse(ctx, status.message_id, footer, {}, { allowPlan: false })
              .catch(() => console.error('[msb/bot] attachment footer delivery failed'));
          } else {
            await ctx.api.deleteMessage(chatId, status.message_id, presentationSignal(AbortSignal.timeout(15_000))).catch(() => {});
          }
        } else if (!photosInMessage) {
          await deliverTurnResponse(ctx, status.message_id, replyText, telemetry, { restoreText });
          deliveredText = cleanText; delivered = true;
        }
      } else {
        const rich = await deliverTurnResponse(ctx, status.message_id, replyText, telemetry, {
          restoreText, photos: lifted.photos, cwd: out.cwd,
        });
        deliveredText = cleanText; delivered = true;
        const separate = rich.photosInMessage
          ? [...(rich.failedPhotos || []), ...media.items]
          : [...photoItems, ...media.items];
        if (separate.length) {
          await sendMediaQueue(ctx.api, chatId, separate, { threadId: thread, cwd: out.cwd });
        }
      }
      if (delivered && telegramTopic) await rememberTopicExchange(ctx, telegramTopic, text, deliveredText, telemetry.context);
      if (out.bootstrapComplete) await deliverBootstrapServices(ctx);
    } catch (err) {
      await progress?.stop();
      if (signal.aborted) await stopped().catch(() => {});
      else {
        outcome = responseReady ? 'delivery_error' : 'error';
        turn.completed = true;
        if (voice && err.code === 'STT_NOT_CONFIGURED') {
          if (status) await ctx.api.deleteMessage(chatId, status.message_id, presentationSignal(AbortSignal.timeout(15_000))).catch(() => {});
          const thread = (ctx.message || ctx.callbackQuery?.message)?.message_thread_id;
          await ctx.reply(STT_ONBOARDING.text, { reply_markup: STT_ONBOARDING.reply_markup, ...(thread && thread !== 1 ? { message_thread_id: thread } : {}) });
        } else {
          let error = voice && !transcribed
            ? `❌ Не удалось обработать голосовое: ${String(err.message).slice(0, 200)}\n\nПопробуй ещё раз или напиши текстом.`
            : entry.attachment
              ? `❌ Ошибка: ${String(err.message).slice(0, 200)}`
              : `❌ Ошибка: ${String(err.message).slice(0, 300)}`;
          if (turn.pendingClaimed && !turn.pendingLaunched) error +=
            '\n\nЗапрос сохранён; повторно отправлять его не нужно. Продолжу при следующем сообщении.';
          await deliverTurnResponse(ctx, status?.message_id, error, {}, { allowPlan: false });
          deliveredText = error; delivered = true;
        }
      }
    } finally {
      if (!providerStarted && !legacyDeferred && !signal.aborted && entry.admittedLegacyRuns?.length) {
        try {
          if ((await loadState()).state.costPaused) await deferClaimedLegacyTimerRuns(entry.admittedLegacyRuns, { signal });
        } catch { console.error('[msb/bot] Could not retain paused legacy timer'); }
      }
      await progress?.stop();
      if (transcription && !transcribed) await ctx.api.deleteMessage(chatId, transcription.message_id, presentationSignal(AbortSignal.timeout(15_000))).catch(() => {});
      turn.completed = true;
      if (running.get(chatId) === turn) running.delete(chatId);
      await history?.finish({ status: signal.aborted ? 'aborted' : outcome, text: deliveredText, delivered, result });
      if (turn.pendingId) {
        const record = (await introJournal.list()).find(item => item.id === turn.pendingId);
        if (record && turn.interruptedByUser) await introJournal.cancelId(record.id);
        else if (record?.status === 'started' && turn.pendingClaimed && !turn.pendingLaunched) await introJournal.release(record.id);
        else if (record?.status === 'started' && delivered) await introJournal.remove(record.id);
        else if (record?.status === 'prepared' &&
            !await introductionPendingCurrent(record, (await loadState()).state, process.env)) {
          await introJournal.cancelId(record.id);
        }
      }
    }
  }

  // Reconstruct only a transport for the captured owner/chat/message IDs. This
  // never injects a Telegram update, repeats STT or downloads an attachment.
  function recoveredContext(record) {
    const options = record.threadId > 1 ? { message_thread_id: record.threadId } : {};
    const type = record.chatId > 0 && record.chatId === record.userId ? 'private' : undefined;
    return { chat: { id: record.chatId, type }, from: { id: record.userId },
      message: { message_id: record.incomingMessageId, ...(record.threadId > 1 ? options : {}) }, api: bot.api,
      reply: (text, extra = {}, signal) => bot.api.sendMessage(record.chatId, text, { ...options, ...extra }, signal) };
  }

  async function recoverIntroPending() {
    if (introRecovery) return introRecovery;
    introRecovery = recoverIntroPendingOnce();
    try { return await introRecovery; } finally { introRecovery = undefined; }
  }

  async function recoverIntroAfterWake(allowed = () => true) {
    // A recovery already deciding to defer for sleep may be finishing now.
    // Wait for that decision to retire, then start a fresh recovery once awake.
    while (introRecovery) await introRecovery.catch(() => {});
    if (!stopping && allowed()) return recoverIntroPending();
  }

  async function recoverIntroPendingOnce() {
    // Preserve prepared, started and stale handoffs while another engine owns
    // the conversation. Reconcile without recursively starting recovery.
    if (await engineSleep.sleeping({ resumeOnWake: false })) return new Set();
    const observedStop = stopEpoch;
    const records = await introJournal.list();
    const { state } = await loadState();
    const accepted = new Set();
    for (const record of records) {
      if (introOwned.has(record.id)) { accepted.add(record.id); continue; }
      if (record.status === 'cancelled') continue;
      if (record.userId !== cfg.adminId) continue;
      if (record.status === 'started' || !await introductionPendingCurrent(record, state, process.env)) {
        const text = record.status === 'started'
          ? 'После перезапуска не удалось определить, завершился ли предыдущий запрос. Проверь результат, прежде чем повторять.'
          : 'Контекст предыдущего запроса изменился. Проверь выбранную беседу и отправь сообщение заново.';
        let notified = false;
        try {
          await bot.api.editMessageText(record.chatId, record.statusId, text, {}, presentationSignal(AbortSignal.timeout(15_000)));
          notified = true;
        } catch {
          try {
            await bot.api.sendMessage(record.chatId, text, record.threadId > 1 ? { message_thread_id: record.threadId } : {},
              presentationSignal(AbortSignal.timeout(15_000)));
            notified = true;
          } catch { /* Keep the private record until the owner can be notified. */ }
        }
        if (notified) await introJournal.remove(record.id);
        continue;
      }
      if (observedStop !== stopEpoch || stopping || introOwned.has(record.id)) continue;
      introOwned.add(record.id);
      accepted.add(record.id);
      inbox.push({ ctx: recoveredContext(record), text: record.prompt, prompt: record.prompt,
        recovered: true, recovery: record, status: { message_id: record.statusId }, voice: false });
    }
    return accepted;
  }
  bot[Symbol.for('msb.recoverIntroPending')] = recoverIntroPending;

  async function acceptVoice(ctx) {
    const { state } = await loadState();
    if (isSetupMode(state)) { await ctx.reply('Сначала подключи AI: /start'); return; }
    if (stopping) return;
    if (await inDigestTopic(ctx)) {
      await ctx.reply('Напиши текстом: номер пункта или «не надо».');
      return;
    }
    // Speech never passes through pending text forms or fabricated updates.
    await recoverIntroPending().catch(() => console.error('[msb/bot] introduction recovery unavailable'));
    inbox.push({ ctx, text: '', voice: true });
  }

  async function attachmentTarget(state,ctx) {
    const address = routedTopicInput(ctx)?.address ?? privateDialogueAddress(state,ctx);
    return batchProvider(await currentTopicState(state,address));
  }

  async function acceptAttachment(ctx, kind, build) {
    const { state } = await loadState();
    if (isSetupMode(state)) {
      await ctx.reply('Сначала подключи AI: /start');
      return;
    }
    if (stopping) return;
    await recoverIntroPending().catch(() => console.error('[msb/bot] introduction recovery unavailable'));
    // Reserve each forwarded photo/document in arrival order, including Telegram groups.
    const attachmentProvider = await attachmentTarget(state,ctx);
    if ((kind === 'document' || kind === 'photo') && attachmentProvider &&
        (isForwarded(ctx.message) || inbox.isCollecting(ctx))) {
      inbox.push({ ...build(false), batchAttachment: kind, attachmentProvider });
      return;
    }
    const groupId = ctx.message?.media_group_id;
    if (groupId && (kind === 'photo' || kind === 'video' || kind === 'document')) {
      const piece = build(true);
      const entry = kind === 'photo' ? albums.addPhoto(groupId, piece)
        : kind === 'video' ? albums.addVideo(groupId, piece)
          : albums.addDocument(groupId, piece);
      if (!entry.presentation) {
        await showInboxStatus(entry,
          kind === 'document' ? '📎 Получаю файлы...' : kind === 'photo' ? '🖼 Получаю медиа...' : '🎥 Получаю медиа...',
        ).catch(() => {});
      }
      return;
    }
    inbox.push(build(false));
  }

  async function acceptPhoto(ctx) {
    const photos = ctx.message?.photo;
    const best = photos?.[photos.length - 1];
    if (!best) return;
    await acceptAttachment(ctx, 'photo', (album) => album
      ? { ctx, photos: [{ fileId: best.file_id, fileSize: best.file_size }], caption: ctx.message.caption }
      : { ctx, text: '', attachment: 'photo' });
  }

  async function acceptVideo(ctx) {
    const video = ctx.message?.video || ctx.message?.video_note;
    if (!video) return;
    await acceptAttachment(ctx, 'video', (album) => album
      ? {
        ctx,
        videos: [{
          fileId: video.file_id,
          fileSize: video.file_size,
          duration: video.duration || 0,
          isNote: Boolean(ctx.message?.video_note),
        }],
        caption: ctx.message.caption,
      }
      : { ctx, text: '', attachment: 'video' });
  }

  async function acceptAnimation(ctx) {
    if (!ctx.message?.animation) return;
    await acceptAttachment(ctx, 'animation', () => ({ ctx, text: '', attachment: 'animation' }));
  }

  async function acceptDocument(ctx) {
    const doc = ctx.message?.document;
    if (!doc) return;
    // A forwarded voice note can arrive as an ogg/opus file instead of message.voice.
    if (voiceNoteFile(ctx.message)?.kind === 'file' && (isForwarded(ctx.message) || inbox.isCollecting(ctx))) {
      await acceptVoice(ctx);
      return;
    }
    await acceptAttachment(ctx, 'document', (album) => album
      ? {
        ctx,
        docs: [{
          fileId: doc.file_id,
          fileName: doc.file_name || 'document',
          fileSize: doc.file_size || 0,
          mimeType: doc.mime_type || '',
        }],
        caption: ctx.message.caption,
      }
      : { ctx, text: '', attachment: 'document' });
  }

  async function acceptSticker(ctx) {
    if (!ctx.message?.sticker) return;
    await acceptAttachment(ctx, 'sticker', () => ({ ctx, text: '', attachment: 'sticker' }));
  }

  async function acceptAudio(ctx) {
    if (!ctx.message?.audio) return;
    await acceptAttachment(ctx, 'audio', () => ({ ctx, text: '', attachment: 'audio' }));
  }

  const messageHandlers = [
    ['text', acceptText], ['voice', acceptVoice], ['photo', acceptPhoto],
    ['video', acceptVideo], ['video_note', acceptVideo], ['animation', acceptAnimation],
    ['document', acceptDocument], ['sticker', acceptSticker], ['audio', acceptAudio],
  ];
  for (const [type, handler] of messageHandlers) bot.on(`message:${type}`, handler);

  // A lobby selection enters the same path as an ordinary input to the topic.
  topicHooks.admit = async ctx => {
    if (stopping) return false;
    const handler = messageHandlers.find(([type]) => ctx?.message?.[type])?.[1];
    if (!handler) return false;
    await handler(ctx);
    return true;
  };

  // set commands after start
  bot.api
    .setMyCommands(commandsForEngine('cc', process.env.JARVIS_CC_ONLY === '1'))
    .catch((err) => console.error('[msb/bot] setMyCommands failed:', err.message));

  installUpdateHook(bot.constructor);
  return bot;
}

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export async function runPolling(bot, { log = console.error } = {}) {
  let fastFails = 0;
  for (;;) {
    try {
      log('[msb/bot] starting polling (open-core)');
      await bot.start({
        onStart: (info) => log(`[msb/bot] @${info.username} ready`),
      });
      return;
    } catch (err) {
      const msg = String(err?.message || err);
      if (/401|Unauthorized|Not Found/i.test(msg)) {
        log(`[msb/bot] Token invalid (${msg.slice(0, 100)}). Bot will not poll Telegram.`);
        return;
      }
      try {
        await bot.stop();
      } catch {
        /* ignore */
      }
      fastFails += 1;
      if (fastFails < 5) {
        const wait = Math.min(30_000, fastFails * 5000);
        log(`[msb/bot] bot.start() failed (${fastFails}/5), retry in ${wait / 1000}s: ${msg.slice(0, 200)}`);
        await sleep(wait);
        continue;
      }
      if (/409|Conflict/i.test(msg)) {
        log('[msb/bot] 409 Conflict persists. Retrying every 300s until the path is free.');
        await sleep(300_000);
        fastFails = 0;
        continue;
      }
      log(`[msb/bot] bot.start() failed after retries: ${msg.slice(0, 200)}`);
      log('[msb/bot] Bot not polling. Heartbeat still running.');
      return;
    }
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
