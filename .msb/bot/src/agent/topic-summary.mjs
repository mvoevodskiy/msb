/**
 * Build a preview in the source's own native history under the read-only shim
 * policy. Runs from the [Telegram FIFO](../telegram/bot.mjs) without the normal
 * turn's state/usage/marker processing and only for a verified source slot.
 */
import { loadState } from '../state.mjs';
import { capturedCodexIsSleeping } from '../engines/codex-sleep.mjs';
import { privateTopicEntry, projectTopicState, readPrivateTopicScope } from '../sessions/private-topic.mjs';
import { captureCodexProfile } from './context.mjs';
import { runClaudeTurn } from './claude.mjs';

export async function summarizeTopic(plan, chatId, signal, env = process.env) {
  if (plan.summarized) return plan.summarized;
  signal.throwIfAborted();
  const { state } = await loadState(env);
  const { source } = plan.transfer;
  const address = {chatId, threadId:source.threadId};
  const row = privateTopicEntry(state,address)?.row;
  const scope = await readPrivateTopicScope(state,address,env);
  if (state.costPaused || !scope || scope.sessionId !== source.sessionId || (row?.revision || 0) !== source.revision ||
      (row?.generation || 0) !== source.generation) return null;
  if (await capturedCodexIsSleeping(projectTopicState(state,address),env)) return null;
  const selection = plan.boundary
    ? 'Возьми только завершённую работу после прежнего запроса ' + JSON.stringify(plan.boundary) +
      '. Если однозначно найти этот запрос не получается, ответь только CONTEXT_BOUNDARY_MISSING.'
    : plan.hasHistoricalTurns
      ? 'Возьми завершённую работу из истории этой беседы.'
      : 'Возьми только завершённую работу из приведённых ниже ходов. При необходимости найди полную формулировку этих же ходов в истории.';
  const prompt = selection + '\n\n' +
    'Подготовь справку для продолжения работы другой моделью. Включи задачи, принятые решения, результаты, ' +
    'важные ссылки и открытые вопросы. Не повторяй контекст, который только импортировали в эту беседу. ' +
    'Не включай ключи доступа. Ничего не выполняй и не изменяй. Верни только справку до 3000 символов.\n\n' +
    plan.transfer.boundary + '\n\n' + plan.excerpts;
  const { providerId, sessionId, model, cwd, profileDir, endpoint } = scope;
  const codexProfile = providerId === 'codex' ? { ...captureCodexProfile(env), CODEX_HOME:profileDir } : undefined;
  const result = await runClaudeTurn({ prompt, providerId, sessionId, cwd, codexProfile, separateTopic:true,
    topicSummary:true, topicModel:model, topicEndpoint:endpoint, signal });
  return !result.isError && !result.aborted && result.sessionIdObserved && result.sessionId === sessionId &&
    result.providerId === providerId && result.text !== 'CONTEXT_BOUNDARY_MISSING' ? result.text : null;
}
