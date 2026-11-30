/**
 * The [/compact route](./bot.mjs) captures the logical primary topic while
 * reserving its FIFO position. This module keeps the receipt in that Telegram topic, acquires
 * the [shared lease](../agent/session-operation.mjs), and fences the
 * [provider compaction](../agent/compact.mjs) against session changes.
 * [Topic queue checks](../../tests/private-topic-menu.test.mjs) and
 * [ordinary command checks](../../tests/menu-handlers.test.mjs).
 */
import { loadState } from '../state.mjs';
import { privateTopicBinding, privateTopicEntry, projectTopicState, readPrivateTopicScope } from '../sessions/private-topic.mjs';
import { capturedCodexIsSleeping } from '../engines/codex-sleep.mjs';
import { compactSession } from '../agent/compact.mjs';
import { trySessionOperation, waitForSessionOperation } from '../agent/session-operation.mjs';
import { presentationSignal } from './presentation-api.mjs';
import { messageThread } from './private-topics.mjs';

const queued = '⏳ в очереди';
const stopped = 'Моя остановочка ✋🏽⛔️';
const stale = 'Сессия или движок изменились; сжатие не запускалось.';

export function topicCompactTarget(stored, address) {
  const entry = privateTopicEntry(stored,address);
  if (!entry?.primary) return null;
  const state = projectTopicState(stored,address);
  const binding = privateTopicBinding(stored,entry);
  return { address, threadId:entry.id, generation:entry.row.generation || 0, sessionId:state.ccSessionId,
    engine:state.engine || 'cc', provider:state.extAuthBypass || 'claude', project:state.activeProject ?? null,
    cwd:binding?.cwd, profileDir:binding?.profileDir };
}

function sameTopic(expected, actual, allowUnassigned = false) {
  if (!actual || expected.threadId !== actual.threadId || expected.generation !== actual.generation ||
      expected.engine !== actual.engine || expected.provider !== actual.provider || expected.project !== actual.project) return false;
  return ['sessionId','cwd','profileDir'].every(key => expected[key] === actual[key] ||
    (allowUnassigned && !expected[key]));
}

export async function executeCompact(ctx, turn, { entry, compactProvider } = {}) {
  const { id:chatId } = ctx.chat;
  const signal = turn.controller.signal;
  const threadId = messageThread(ctx);
  const options = threadId > 1 ? {message_thread_id:threadId} : {};
  let release, status, typing, typingBusy = false;
  const typingAbort = new AbortController();
  presentationSignal(typingAbort.signal);
  const stopTyping = () => { clearInterval(typing); typingAbort.abort(); };
  signal.addEventListener('abort',stopTyping,{once:true});

  async function present(text, abort = AbortSignal.timeout(15_000)) {
    const request = presentationSignal(abort);
    if (status?.message_id) {
      try {
        await ctx.api.editMessageText(chatId,status.message_id,text,{},request);
        return;
      } catch {
        abort.throwIfAborted();
      }
    }
    status = await ctx.reply(text,options,request);
  }

  try {
    await entry?.presentation?.catch(() => {});
    status = entry?.status;
    if (signal.aborted) {
      if (status) await present(stopped);
      return;
    }
    const target = await entry?.compact;
    if (signal.aborted) { if (status) await present(stopped); return; }
    if (entry && !target) { await present('Сессия этой темы сейчас недоступна.'); return; }
    if (target) {
      release = trySessionOperation();
      if (!release) {
        if (!status) await present(queued);
        release = await waitForSessionOperation(signal);
        if (!release) { await present(stopped); return; }
      }
    }
    const { state:stored } = await loadState();
    const address = target?.address;
    const launched = target && topicCompactTarget(stored,address);
    const state = projectTopicState(stored,address);
    if (signal.aborted) { if (status) await present(stopped); return; }
    if (target && !sameTopic(target,launched,true)) { await present(stale); return; }
    if (target && await capturedCodexIsSleeping(state)) {
      await present(signal.aborted ? stopped : 'Codex на паузе.');
      return;
    }
    const scoped = state !== stored;
    const scope = scoped ? await readPrivateTopicScope(stored,address) : null;
    if (signal.aborted) { if (status) await present(stopped); return; }
    if (scoped && !scope) { await present('Сессия этой темы сейчас недоступна.'); return; }
    if (!state.ccSessionId && state.engine !== 'oc') {
      await present('Нет активной CC-сессии. Напиши что-нибудь сначала.');
      return;
    }
    await present('🗜️ Сжимаю контекст...',AbortSignal.any([signal,AbortSignal.timeout(15_000)]));
    if (signal.aborted) { await present(stopped); return; }
    const tick = () => {
      if (typingBusy || typingAbort.signal.aborted) return;
      typingBusy = true;
      Promise.resolve().then(() => {
        if (!typingAbort.signal.aborted) return ctx.api.sendChatAction(chatId,'typing',options,typingAbort.signal);
      }).catch(() => {}).finally(() => { typingBusy = false; });
    };
    tick();
    typing = setInterval(tick,4_000);
    typing.unref?.();

    const isCurrent = async () => {
      const { state:latest } = await loadState();
      if (target) {
        if (!sameTopic(launched,topicCompactTarget(latest,address))) return false;
        if (!scope) return true;
        const currentScope = await readPrivateTopicScope(latest,address);
        return currentScope?.cwd === scope.cwd && currentScope?.profileDir === scope.profileDir;
      }
      return latest.ccSessionId === state.ccSessionId && latest.engine === state.engine &&
        latest.extAuthBypass === state.extAuthBypass && latest.activeProject === state.activeProject &&
        (latest.sessionEpoch || 0) === (state.sessionEpoch || 0);
    };
    const result = await compactSession(state,{signal,isCurrent,compactProvider});
    stopTyping();
    if (!signal.aborted) turn.completed = true;
    if (signal.aborted) await present(stopped);
    else if (result.aborted) await present(stale);
    else if (result.ok && result.compacted === false) await present(result.text);
    else if (result.ok) await present(await isCurrent()
      ? '🗜️ Контекст успешно сжат. Жду команду.' : '🗜️ Контекст прежней сессии успешно сжат.');
    else await present('Не получилось сжать: ' + (result.error || 'действие не подтверждено'));
  } catch {
    await present(signal.aborted ? stopped : 'Не получилось сжать: ошибка запуска.').catch(() => {});
  } finally {
    stopTyping();
    signal.removeEventListener('abort',stopTyping);
    release?.();
  }
}
