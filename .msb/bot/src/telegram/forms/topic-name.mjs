/**
 * One naming form for the command and the topic button. [Menu](../topic-menu.mjs)
 * authorizes the chat. [PendingInputs](../pending-input.mjs) owns the draft,
 * [provision](../topic-provision.mjs) owns Telegram creation and reservation.
 * [Checks](../../../tests/topic-sessions.test.mjs).
 */
import { selectedSessionProvider } from '../../../shared/session-starts.mjs';
import { loadState } from '../../state.mjs';
import { createDialogueTopic, topicCreateError } from '../topic-provision.mjs';
import { openTopicsScreen } from '../screens/topics.mjs';

export const TOPIC_NAME_INPUT = 'topic-name';
const READY = 'Темы готовы. Открой нужную беседу.';

export async function askTopicName(ctx, pending, state, threadId) {
  const options = threadId > 1 ? { message_thread_id: threadId } : {};
  if (state.privateTopics?.pending) {
    await ctx.reply(topicCreateError(new Error('pending')), options);
    return;
  }
  await ctx.reply('Как назвать новую тему? Отправь название следующим сообщением.', options);
  pending.advance(ctx.chat.id, TOPIC_NAME_INPUT, {
    threadId, providerId: selectedSessionProvider(state), project: state.activeProject ?? null,
  });
}

export async function consumeTopicName(api, ctx, pending, threadId) {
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
  pending.delete(chatId);
  let thread;
  try {
    thread = await createDialogueTopic(api, chatId, {
      name, ...(draft.providerId ? { providerId: draft.providerId } : {}), project: draft.project,
    }, { reuseName: true });
  } catch (error) {
    await ctx.reply(topicCreateError(error), options);
    return true;
  }
  const { state } = await loadState();
  const view = openTopicsScreen(state, { focusThreadId: thread, showTransfers: false });
  await ctx.reply(READY, { ...options, reply_markup: view?.keyboard });
  return true;
}
