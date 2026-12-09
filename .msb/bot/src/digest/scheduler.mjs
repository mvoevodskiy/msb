/**
 * Тик разбора бесед. Шлёт только основной бот.
 * Остальные боты на том же тике забирают пакет переноса.
 * Вход: [main](../main.mjs). Проверки логики: [digest-board](../../tests/digest-board.test.mjs).
 */
import os from 'node:os';
import { trySessionOperation } from '../agent/session-operation.mjs';
import { homeDir } from '../paths.mjs';
import { loadState } from '../state.mjs';
import { applyIncoming } from './apply.mjs';
import { createDialogueTopic } from '../telegram/topic-provision.mjs';
import { topicsActive } from '../sessions/topic.mjs';
import { DIGEST_TOPIC_NAME } from './policy.mjs';
import { readBoard, updateBoard } from './store.mjs';
import { runDigestTick } from './tick.mjs';

const TICK_MS = 5 * 60 * 1000;
const START_DELAY_MS = 50_000;

export function startDigestScheduler({ api, adminId, runCodex, log = console.error } = {}) {
  let stopped = false;
  let busy = false;
  const boot = setTimeout(tick, START_DELAY_MS);
  const timer = setInterval(tick, TICK_MS);
  boot.unref?.();
  timer.unref?.();

  async function tick() {
    if (stopped || busy || !api || !adminId) return;
    busy = true;
    try {
      await applyIncoming(api, adminId).catch(error => log(`[msb/digest] handoff: ${error.message}`));
      await runDigestTick({
        complete: (prompt, opts) => completeWithCodex(runCodex, prompt, opts),
        ensureTopic: () => ensureDigestTopic(api),
        send: payload => sendDigest(api, adminId, payload),
        log,
      });
    } catch (error) {
      log(`[msb/digest] tick: ${error.message}`);
    } finally {
      busy = false;
    }
  }

  return {
    stop() {
      stopped = true;
      clearTimeout(boot);
      clearInterval(timer);
    },
    tickNow: tick,
  };
}

async function ensureDigestTopic(api) {
  const { state } = await loadState();
  if (!topicsActive(state) || !state.privateTopics?.chatId) return null;
  const board = await readBoard();
  if (board.topicThreadId && state.privateTopics.topics?.[board.topicThreadId]) return board.topicThreadId;
  const threadId = await createDialogueTopic(api, state.privateTopics.chatId, {
    name: DIGEST_TOPIC_NAME, digest: true,
  });
  if (!threadId) return null;
  await updateBoard(current => {
    current.topicThreadId = threadId;
    return current;
  });
  return threadId;
}

async function sendDigest(api, adminId, { threadId, text }) {
  const { state } = await loadState();
  const chatId = state.privateTopics?.chatId || adminId;
  const extra = threadId > 1 ? { message_thread_id: threadId } : {};
  return api.sendMessage(chatId, text, {
    parse_mode: 'HTML', ...extra, link_preview_options: { is_disabled: true },
  });
}

async function completeWithCodex(runCodex, prompt, { signal } = {}) {
  if (typeof runCodex !== 'function') return '';
  const { state } = await loadState();
  if (state.costPaused) return '';
  const release = trySessionOperation();
  if (!release) {
    const busy = new Error('разбор бесед ждёт свободный ход');
    busy.code = 'DIGEST_BUSY';
    throw busy;
  }
  try {
    const result = await runCodex({
      cwd: os.tmpdir(),
      prompt,
      tools: [],
      directories: [],
      denied: [homeDir()],
      signal: signal || AbortSignal.timeout(90_000),
      canLaunch: async () => true,
    });
    if (!result || result.isError) return '';
    return String(result.text || '');
  } finally {
    release();
  }
}
