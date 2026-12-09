/**
 * Old menu/project/page callbacks → existing form or one validated selection path.
 * With dialogue topics the same buttons stay on the topic message and write that
 * topic's project. General only explains where to choose.
 * [Renderer](../screens/projects.mjs), [files](../../projects/files.mjs), [selection](../../projects/selection.mjs).
 * [Contract](../../../tests/reference/parity-projects-contract.txt), [checks](../../../tests/projects.test.mjs),
 * [topic choice](../../../tests/topic-projects.test.mjs).
 */
import {listProjectNames} from '../../projects/files.mjs';
import {resolveProjectReference} from '../../projects/callback-key.mjs';
import {projectSelectionScope, selectProject, selectTopicProject, topicProjectName} from '../../projects/selection.mjs';
import {messageThread, topicReplyOptions} from '../../sessions/topic.mjs';
import {projectsScreen,projectInputScreen} from '../screens/projects.mjs';
import {TOPIC_LIST_CLOSED} from '../screens/shared.mjs';
import {cancelProjectInput} from '../forms/projects.mjs';
import {escapeHtml} from '../edit.mjs';
import {UNHANDLED} from './shared.mjs';

const TOPIC_PROJECT_GENERAL = 'Проект выбирается в теме диалога.';
const TOPIC_PROJECT_UNBOUND = 'Эта тема не привязана к сессии.';

function isProjectData(data) {
  return data==='menu:projects' || data==='menu:newproject' || data==='menu:cancel_newproject'
    || data.startsWith('projects:page:') || data.startsWith('project:');
}

function listedState(state, scope) {
  return scope.kind==='topic' ? {...state, activeProject:topicProjectName(state, scope.threadId)} : state;
}

export async function handleProjectRoute({data,state,show,pending,chatId,msgId,ctx,bot}) {
  if(data==='noop')return;
  const scope=projectSelectionScope(state, messageThread(ctx));
  const threadOptions=topicReplyOptions(scope.threadId || messageThread(ctx));
  if(isProjectData(data) && (scope.kind==='general' || scope.kind==='unbound')) {
    await ctx.reply(scope.kind==='general' ? TOPIC_PROJECT_GENERAL : TOPIC_PROJECT_UNBOUND, threadOptions);
    return;
  }
  const place=view=>scope.kind==='topic' ? {...view, replyThreadId:scope.threadId} : view;
  const shown=listedState(state, scope);
  const back=scope.kind==='topic' ? TOPIC_LIST_CLOSED : undefined;
  if(data==='menu:projects')return show(place(await projectsScreen(shown,0,true,process.env,back)));
  if(data==='menu:newproject') {
    pending.set(chatId,'new-project');
    const draft={promptMessageId:msgId, ...(scope.kind==='topic' ? {threadId:scope.threadId} : {})};
    pending.advance(chatId,'new-project',draft);
    draft.delivery=show(place(projectInputScreen()));
    const sent=await draft.delivery;
    if(pending.payload(chatId)===draft)draft.promptMessageId=sent?.message_id || msgId;
    else if(sent?.message_id&&sent.message_id!==msgId)await bot.api.deleteMessage(chatId,sent.message_id).catch(()=>{});
    return;
  }
  if(data==='menu:cancel_newproject') {
    if(pending.get(chatId)!=='new-project')return;
    const draft=pending.payload(chatId);await draft?.delivery?.catch(()=>{});
    if(pending.payload(chatId)!==draft || (draft?.promptMessageId && draft.promptMessageId!==msgId))return;
    cancelProjectInput(pending,chatId);
    if(msgId)await bot.api.deleteMessage(chatId,msgId).catch(()=>{});
    return;
  }
  if(data.startsWith('projects:page:'))return show(place(await projectsScreen(shown,parseInt(data.slice(14),10),true,process.env,back)));
  if(!data.startsWith('project:'))return UNHANDLED;
  const reference=data.slice(8);
  let name;
  if(reference!=='__default__') {
    name=resolveProjectReference(reference,reference.startsWith('p~')?await listProjectNames():[]);
    if(name===null)return; // Unknown opaque references cannot redraw/cancel a newer form.
  }
  try {
    const selected=scope.kind==='topic' ? await selectTopicProject(scope.threadId, name) : await selectProject(name);
    if(scope.kind==='topic' && !selected) {
      await ctx.reply(TOPIC_PROJECT_UNBOUND, threadOptions);
      return;
    }
    cancelProjectInput(pending,chatId);
    return show(place({text:name===undefined?'📂 Переключился на базовый workspace (<code>~/workspace</code>)':`📍 Переключился на проект <code>${escapeHtml(name)}</code>`}));
  } catch { await ctx.reply(`❌ Проект <code>${escapeHtml(name)}</code> не найден.`,{parse_mode:'HTML', ...threadOptions}); }
}
