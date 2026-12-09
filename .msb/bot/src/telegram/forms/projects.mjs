/**
 * Old project-name form → validated scaffold → one [selection](../../projects/selection.mjs).
 * A topic draft stores its thread and activates only that topic.
 * Input ownership remains in [PendingInputs](../pending-input.mjs); voice never consumes it.
 * [Routes](../routes/projects.mjs), [presentation](../screens/projects.mjs), [checks](../../../tests/projects.test.mjs).
 */
import {createProjectFiles} from '../../projects/files.mjs';
import {selectProject, selectTopicProject} from '../../projects/selection.mjs';
import {topicReplyOptions} from '../../sessions/topic.mjs';
import {PROJECT_INVALID,projectCreatedText} from '../screens/projects.mjs';

export function cancelProjectInput(pending, chatId) {
  if(pending.get(chatId)==='new-project')pending.delete(chatId);
}
export async function handleProjectNameInput({ctx,text,pending,chatId}) {
  const name=text.trim().toLowerCase();
  const threadId=pending.payload(chatId)?.threadId;
  const options={parse_mode:'HTML', ...topicReplyOptions(threadId)};
  if(!/^[a-z0-9_-]{1,40}$/.test(name)) { await ctx.reply(PROJECT_INVALID, options);return; }
  pending.delete(chatId);
  try {
    await createProjectFiles(name);
    const state=threadId ? await selectTopicProject(threadId, name) : await selectProject(name);
    if(threadId && !state) { await ctx.reply('Эта тема не привязана к сессии.', options); return; }
    await ctx.reply(projectCreatedText(name,{engine:state.engine}), options);
  } catch(error) { await ctx.reply('❌ Ошибка: '+String(error.message), options); }
}
