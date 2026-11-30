/**
 * Saved row callback -> validated project + ID in one [state](../state.mjs) transaction.
 * [Scope](./scope.mjs) owns provider identity; [project reset](../projects/selection.mjs)
 * cancels all old-cwd slots only on a project transition. No native auth/history I/O.
 * [Routes](../telegram/routes/sessions.mjs), [checks](../../tests/sessions.test.mjs).
 */
import {loadState,updateState,NO_STATE_WRITE} from '../state.mjs';
import {invalidateFirstSession} from '../../shared/session-starts.mjs';
import {applyProjectSelection} from '../projects/selection.mjs';
import {resolveProjectDirectory} from '../projects/paths.mjs';
import {cliSessionEntries,historyProvider} from './scope.mjs';
import {resolveSessionReference} from './callback-key.mjs';
import {clearOpenClawSession} from './openclaw.mjs';
import {resetCodexBootstrap} from '../agent/codex-bootstrap.mjs';
import {clearPrivateTopicSession, mirrorPrimarySession, privateTopicBinding, privateTopicEntry, privateTopicIdUsed, projectTopicState} from './private-topic.mjs';
const project=row=>row.project || undefined;
const epoch=state=>state.sessionEpoch || 0;
function clearParkedProvider(state,provider) {
  const slots=state.parkedCcSessions;
  if(!slots || typeof slots!=='object' || Array.isArray(slots) || !Object.hasOwn(slots,provider))return;
  const next={...slots};delete next[provider];
  if(Object.keys(next).length)state.parkedCcSessions=next;else delete state.parkedCcSessions;
}
export function resetCliConversation(env=process.env, {bootstrapScope, telegramTopic}={}) {
  return updateState(state=>{
    if(clearPrivateTopicSession(state, telegramTopic)) {
      resetCodexBootstrap(state, bootstrapScope);
      return state;
    }
    if(state.engine==='oc')clearOpenClawSession(state);
    else{
      invalidateFirstSession(state);
      delete state.ccSessionId;
    }
    resetCodexBootstrap(state,bootstrapScope);
    state.sessionEpoch=(Number.isSafeInteger(state.sessionEpoch)?state.sessionEpoch:0)+1;
    return state;
  },env);
}
export async function selectSavedSession(reference,env=process.env, telegramTopic) {
  const {state:stored}=await loadState(env);
  const snapshot=projectTopicState(stored,telegramTopic),provider=historyProvider(snapshot,env);
  const topic=privateTopicEntry(stored,telegramTopic);
  const binding=privateTopicBinding(stored,topic);
  const entries=cliSessionEntries(snapshot,env),id=resolveSessionReference(reference,entries.map(row=>row.id));
  const matches=entries.filter(row=>row.id===id);
  if(!provider || matches.length!==1)return null;
  const chosen=matches[0],targetProject=project(chosen);
  if(targetProject)await resolveProjectDirectory(targetProject,env);
  let selected=null;
  await updateState(state=>{
    const effective=projectTopicState(state,telegramTopic);
    if(historyProvider(effective,env)!==provider || effective.engine!==snapshot.engine || epoch(effective)!==epoch(snapshot))return NO_STATE_WRITE;
    const current=cliSessionEntries(effective,env).filter(row=>row.id===id);
    if(current.length!==1 || project(current[0])!==targetProject)return NO_STATE_WRITE;
    if (binding) {
      const entry=privateTopicEntry(state,telegramTopic);
      if (!entry?.primary || entry.id!==topic.id || (entry.row.revision || 0)!==(topic.row.revision || 0) ||
          effective.ccSessionId!==snapshot.ccSessionId ||
          (id!==snapshot.ccSessionId && privateTopicIdUsed(state, entry, provider, id))) return NO_STATE_WRITE;
      clearPrivateTopicSession(state,telegramTopic);
      entry.row.binding = { ...entry.row.binding, sessionId:id, project:targetProject ?? null };
      mirrorPrimarySession(state,provider,id);
      if (state.extAuthBypass===provider) {
        state.activeProject=targetProject;
        delete state.lastCcUsage;
      }
      selected={...current[0]};
      return state;
    }
    if((state.activeProject || undefined)!==targetProject)applyProjectSelection(state,targetProject);
    else {
      invalidateFirstSession(state);clearParkedProvider(state,provider);delete state.lastCcUsage;
      state.sessionEpoch=(Number.isSafeInteger(state.sessionEpoch)?state.sessionEpoch:0)+1;
    }
    state.ccSessionId=id;selected={...current[0]};return state;
  },env);
  return selected;
}
