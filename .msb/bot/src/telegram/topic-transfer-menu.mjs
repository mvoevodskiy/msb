/**
 * Owner-only controls in [/sessions](./private-topic-menu.mjs). Preview
 * generation enters the [ordinary FIFO](./bot.mjs). Confirmation reuses the
 * [topic manager](./private-topics.mjs) and saves a pending one-shot delivery.
 */
import { createHash } from 'node:crypto';
import { loadState, NO_STATE_WRITE, updateState } from '../state.mjs';
import { summarizeTopic } from '../agent/topic-summary.mjs';
import { topicProviderChoice, topicProviderLabel } from '../sessions/private-topic.mjs';
import { approveTopicTransfer, bindTopicTransfer, cancelTopicTransfer, findTopicTransfer,
  planTopicTransfer, resolveTopicTransfer, saveTopicPreview, topicTransferChoice, topicTransferDestination } from '../sessions/topic-transfer.mjs';
import { creationError, topicLink } from './private-topics.mjs';

const callback = (label, action, data) => ({text:label,callback_data:'topicx:' + action + ':' + data});
const label = choice => topicProviderLabel(choice.providerId,choice.model);
const choiceKey = choice => createHash('sha256').update(JSON.stringify([choice.providerId,choice.model || '',choice.endpoint || ''])).digest('hex').slice(0,12);
const preset = {
  unavailable: 'Эту тему сейчас нельзя перенести. Открой /sessions и проверь сессии и выбранного провайдера.',
  project: 'Связанные темы сейчас открыты в разных проектах. Проверь проекты, прежде чем переносить контекст.',
  history_gap: 'Не удалось выделить новый контекст после прошлого переноса. История доступна в исходной теме.',
};
const keyboard = (...buttons) => ({inline_keyboard:buttons.filter(Boolean).map(button => [button])});

export function topicTransferButtons(state, profile, id, choice) {
  const threadId = Number(id);
  const operations = Object.values(profile?.transfers || {}).filter(transfer =>
    transfer.source.threadId === threadId && ['approved','ready','sending'].includes(transfer.phase));
  const buttons = operations.map(transfer => callback(
    transfer.phase === 'sending' ? 'Проверить перенос в ' + transfer.title : 'Перенос в ' + transfer.title,
    'view',transfer.id));
  const route = topicTransferChoice({...state,privateTopics:profile},{chatId:profile?.chatId,threadId},choice);
  if (route && !operations.some(transfer => transfer.choice.providerId === choice.providerId)) {
    buttons.push(callback('Продолжить с ' + label(route.target?.binding || choice),'go',id + ':' + choiceKey(choice)));
  }
  return buttons;
}

export function createTopicTransferMenu({provision,enqueue,readModel,busy}) {
  async function show(reply, transfer, profile) {
    const open = transfer.target && topicLink(profile,transfer.target.threadId);
    if (transfer.phase === 'preview') return reply('Справка для темы «' + transfer.title + '»\n\n' + transfer.summary,
      keyboard(callback('Подтвердить перенос','confirm',transfer.id),callback('Отмена','cancel',transfer.id)));
    if (transfer.phase === 'ready') return reply('Открой «' + transfer.title +
      '» и отправь следующее сообщение. Добавлю к нему подтверждённую справку.',
      keyboard(open,callback('Отменить перенос','cancel',transfer.id)));
    if (transfer.phase === 'sending') {
      if (busy()) return reply('Ход с переносом ещё выполняется. Проверь его через /sessions после ответа.', keyboard(open));
      return reply('Не удалось подтвердить доставку справки. Проверь беседу в теме «' + transfer.title +
        '», прежде чем повторять перенос.',
        keyboard(open,transfer.target?.sessionId && callback('Справка уже учтена','seen',transfer.id),
          callback('Разрешить повтор на следующем сообщении','retry',transfer.id)));
    }
    if (transfer.phase === 'approved') return reply('Перенос подтверждён. Открой или создай связанную тему.',
      keyboard(callback('Продолжить перенос','confirm',transfer.id)));
    return reply(transfer.phase === 'delivered' ? 'Справка уже передана в тему «' + transfer.title + '».' :
      'Перенос отменён. Его можно начать заново через /sessions.',keyboard(open));
  }

  return async function handle(ctx, state, reply, answer) {
    const data = ctx.callbackQuery?.data;
    if (!data?.startsWith('topicx:')) return false;
    await answer();
    const chatId = ctx.chat.id;
    if (!state.privateTopics?.primaryThreadId) { await reply(preset.unavailable); return true; }
    const [,action,id,expected] = data.split(':');
    const choice = await topicProviderChoice(state,readModel);
    if (action === 'go') {
      const threadId = Number(id);
      if (!Number.isSafeInteger(threadId) || threadId <= 1 || !choice || choiceKey(choice) !== expected ||
          !topicTransferChoice(state,{chatId,threadId},choice)) {
        await reply('Выбор провайдера или тема изменились. Открой /sessions.');
        return true;
      }
      enqueue(ctx,threadId,async signal => {
        const {state: latest} = await loadState();
        if (choiceKey(await topicProviderChoice(latest,readModel) || {}) !== expected) {
          await reply('Выбор провайдера изменился. Открой /sessions.');
          return;
        }
        const plan = planTopicTransfer(latest,{chatId,threadId},choice);
        if (plan.status === 'existing') return show(reply,plan.transfer,latest.privateTopics);
        if (plan.status === 'up_to_date') return reply('В этой теме пока нет новой работы для переноса.',
          keyboard(topicLink(latest.privateTopics,plan.targetId)));
        if (plan.status !== 'preview') return reply(preset[plan.status]);
        let summary;
        try { summary = await summarizeTopic(plan,chatId,signal); }
        catch { if (signal.aborted) return; }
        if (signal.aborted) return;
        if (!summary) return reply('Не удалось подготовить справку. Проверь подключение исходного провайдера и повтори через /sessions.');
        let saved;
        const next = await updateState(s => {
          if (signal.aborted || !saveTopicPreview(s,chatId,plan.transfer,summary)) return NO_STATE_WRITE;
          saved = true;
          return s;
        });
        if (!saved) return reply('Контекст изменился или справка вышла слишком длинной. Сформируй её заново через /sessions.');
        return show(reply,findTopicTransfer(next.privateTopics,plan.transfer.id),next.privateTopics);
      });
      return true;
    }
    const transfer = findTopicTransfer(state.privateTopics,id);
    if (!transfer) { await reply('Этот перенос больше недоступен. Открой /sessions.'); return true; }
    if (action === 'view') { await show(reply,transfer,state.privateTopics); return true; }
    if (['cancel','retry','seen'].includes(action)) {
      let changed;
      const current = await updateState(s => {
        if (action !== 'cancel' && busy()) return NO_STATE_WRITE;
        changed = action === 'cancel' ? cancelTopicTransfer(s,chatId,id)
          : resolveTopicTransfer(s,chatId,id,action === 'retry' ? 'retry' : 'delivered');
        return changed ? s : NO_STATE_WRITE;
      });
      if (changed) await show(reply,findTopicTransfer(current.privateTopics,id),current.privateTopics);
      else await reply('Перенос уже выполняется или его состояние изменилось. Открой /sessions.');
      return true;
    }
    if (action !== 'confirm') { await reply('Открой /sessions для управления переносом.'); return true; }

    let approved;
    const accepted = await updateState(async s => {
      const latest = findTopicTransfer(s.privateTopics,id);
      if (latest?.phase === 'approved') { approved = latest; return NO_STATE_WRITE; }
      approved = approveTopicTransfer(s,chatId,id,await topicProviderChoice(s,readModel));
      return approved ? s : NO_STATE_WRITE;
    });
    if (!approved) {
      const latest = findTopicTransfer(accepted.privateTopics,id);
      if (latest && latest.phase !== 'preview') await show(reply,latest,accepted.privateTopics);
      else await reply('Тема, контекст или выбранный провайдер изменились. Запроси новую справку через /sessions.');
      return true;
    }
    try {
      if (!topicTransferDestination(accepted,chatId,approved)) {
        await provision(chatId,null,approved.title,{binding:approved.choice,familyId:approved.family});
      }
      const next = await updateState(s => {
        const current = findTopicTransfer(s.privateTopics,id);
        return current?.phase === 'approved' && bindTopicTransfer(s,chatId,current) ? s : NO_STATE_WRITE;
      });
      const ready = findTopicTransfer(next.privateTopics,id);
      if (ready?.phase === 'approved') await reply('Пока не удалось назначить перенос. Проверь связанную тему в /sessions.');
      else if (ready) await show(reply,ready,next.privateTopics);
      else await reply('Перенос больше недоступен. Открой /sessions.');
    } catch (error) {
      const current = (await loadState()).state.privateTopics;
      await reply(creationError(error,current?.pending));
    }
    return true;
  };
}
