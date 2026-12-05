/**
 * Names the current and next conversation on first setup, or only the new topic.
 * [Menu](../topic-menu.mjs) authorizes the chat. [PendingInputs](../pending-input.mjs)
 * owns the draft, [provision](../topic-provision.mjs) creates the recorded topics.
 * [Checks](../../../tests/topic-sessions.test.mjs).
 */
import { selectedSessionProvider } from '../../../shared/session-starts.mjs';
import { loadState, updateState, NO_STATE_WRITE } from '../../state.mjs';
import { openTopicRows, prepareFirstTopicSetup } from '../../sessions/topic.mjs';
import { continueFirstTopicSetup, createDialogueTopic, topicCreateError } from '../topic-provision.mjs';
import { openTopicsScreen } from '../screens/topics.mjs';

export const TOPIC_NAME_INPUT = 'topic-name';
const READY = 'Темы готовы. Открой нужную беседу.';
const INCOMPLETE = 'Есть незавершённое создание темы.';

async function replyTopicList(ctx, text, options, focusThreadId) {
  const { state } = await loadState();
  const view = openTopicsScreen(state, { focusThreadId, showTransfers: false });
  await ctx.reply(text, { ...options, reply_markup: view?.keyboard });
}

export async function finishFirstTopicSetup(api, ctx, threadId) {
  const options = threadId > 1 ? { message_thread_id: threadId } : {};
  let thread;
  try { thread = await continueFirstTopicSetup(api, ctx.chat.id); }
  catch (error) { return replyTopicList(ctx, topicCreateError(error), options); }
  await replyTopicList(ctx, READY, options, thread);
}

export async function askTopicName(ctx, pending, state, threadId, { routeSourceId } = {}) {
  const options = threadId > 1 ? { message_thread_id: threadId } : {};
  if (state.privateTopics?.firstTopicSetup) return replyTopicList(ctx, INCOMPLETE, options);
  if (state.privateTopics?.pending) {
    await ctx.reply(topicCreateError(new Error('pending')), options);
    return;
  }
  const first = !openTopicRows(state.privateTopics).length;
  await ctx.reply(first
    ? 'Как назвать текущую сессию? Она сохранит историю. Затем я спрошу название второй.'
    : 'Как назвать новую тему? Отправь название следующим сообщением.', options);
  pending.advance(ctx.chat.id, TOPIC_NAME_INPUT, {
    threadId, first, providerId: selectedSessionProvider(state), project: state.activeProject ?? null,
    sourceSessionId: state.ccSessionId, routeSourceId,
  });
}

export async function consumeTopicName(api, ctx, pending, threadId, { afterCreate } = {}) {
  const text = ctx.message?.text;
  const chatId = ctx.chat.id;
  if (!text || pending.get(chatId) !== TOPIC_NAME_INPUT) return false;
  const draft = pending.payload(chatId);
  if (draft?.threadId !== threadId) return false;
  if (text.trimStart().startsWith('/')) {
    pending.delete(chatId);
    return false;
  }

  const options = threadId > 1 ? { message_thread_id: threadId } : {};
  const name = text.trim().normalize('NFC');
  if (!name || Array.from(name).length > 128 || /[\p{Cc}\p{Cf}]/u.test(name.replaceAll('\u200d', ''))) {
    await ctx.reply('Отправь название одной строкой длиной от 1 до 128 символов.', options);
    return true;
  }
  if (draft.first && !draft.primaryName) {
    await ctx.reply('Как назвать вторую сессию?', options);
    pending.advance(chatId, TOPIC_NAME_INPUT, { ...draft, primaryName: name });
    return true;
  }
  if (draft.first && draft.primaryName.toLowerCase() === name.toLowerCase()) {
    await ctx.reply('Укажи другое название для второй сессии.', options);
    return true;
  }
  pending.delete(chatId);
  if (draft.first) {
    let prepared = false;
    await updateState(state => {
      prepared = prepareFirstTopicSetup(state, chatId, draft.primaryName, name, draft);
      return prepared ? state : NO_STATE_WRITE;
    });
    if (prepared) await finishFirstTopicSetup(api, ctx, threadId);
    else await replyTopicList(ctx, 'Список тем изменился. Открой /sessions.', options);
    return true;
  }
  let thread;
  try {
    thread = await createDialogueTopic(api, chatId, {
      name, ...(draft.providerId ? { providerId: draft.providerId } : {}), project: draft.project,
    }, { reuseName: true });
  } catch (error) {
    await ctx.reply(topicCreateError(error), options);
    return true;
  }
  if (typeof afterCreate === 'function' && await afterCreate(thread, draft.routeSourceId)) return true;
  await replyTopicList(ctx, READY, options, thread);
  return true;
}
