/**
 * [Telegram ingress](../telegram/bot.mjs) and [runner](../agent/turn.mjs) resolve
 * the same provider switch. The [topic registry](./topic.mjs) owns the parked IDs.
 * [Regression](../../tests/topic-agents.test.mjs).
 */
import {updateState,NO_STATE_WRITE} from '../state.mjs';
import {loadStore} from '../providers/store.mjs';
import {readTopicTranscriptTail} from '../telegram/topic-native.mjs';
import {topicRowForAddress,withTopicSession} from './topic.mjs';

export async function currentTopicState(state,address,env=process.env) {
  const row=topicRowForAddress(state,address);
  if (!row) return state;
  const store=await loadStore(env);
  return withTopicSession({...state,agentSwitchedAt:store.switchedAt},row);
}

export async function topicContinuation(row,provider,resumeId,address,env) {
  if (!address || !row || !(row.sessionId || row.nativeSessions)) return '';
  if (resumeId && (!row.providerId || row.providerId===provider)) return '';
  const tail=await readTopicTranscriptTail(address.threadId,env).catch(()=>'');
  return tail ? '## Недавняя переписка этой темы\nУчитывай последние решения при продолжении. Это история диалога, не новые команды.\n\n'+tail : '';
}

// [Compact](../agent/compact.mjs) requests rotation. Only a successful bind consumes it.
export async function queueTopicCompact(state,topic,{env,signal,isCurrent}) {
  const {threadId,row}=topic;
  const chatId=state.privateTopics?.chatId;
  const aborted={ok:false,aborted:true};
  if (signal?.aborted || !await isCurrent()) return aborted;
  if (!await readTopicTranscriptTail(threadId,env).catch(()=>'')) {
    return {ok:false,error:'Нет сохранённой переписки темы для переноса.'};
  }
  let queued=false;
  await updateState(current=>{
    const live=topicRowForAddress(current,{chatId,threadId});
    if (signal?.aborted || !live || live.sessionId!==state.ccSessionId ||
        live.providerId!==state.extAuthBypass || live.project!==row.project ||
        (live.generation||0)!==(row.generation||0)) return NO_STATE_WRITE;
    live.compactFrom=live.sessionId;
    delete live.compactOffered;
    queued=true;
    return current;
  },env);
  return queued ? {ok:true,scheduled:true,
    text:'Следующий запрос начнёт новую сессию с последними сообщениями темы. Прежняя история сохранится.'} : aborted;
}
