/**
 * Turn-start state/env -> native user target, independent of later menu selection.
 * [Runner](../agent/turn.mjs), [marker processor](response-markers.mjs), [old OC eligibility](../../shared/engine-policy.mjs).
 * No filesystem/config writes. [Producer/ingress checks](../../tests/skills-install.test.mjs).
 */
import {portableProvider,portableRoot} from './portable.mjs';
import {homeDir} from '../paths.mjs';
import {selectedSessionProvider} from '../../shared/session-starts.mjs';
import {claudeOnly} from '../../shared/engine-policy.mjs';
export function captureSkillInstallTarget(state,env=process.env) {
  const providerId=selectedSessionProvider(state);
  if(state.engine!=='oc' && portableProvider(providerId)) {
    return Object.freeze({providerId,home:homeDir(env),portableRoot:portableRoot(env)});
  }
  return Object.freeze({providerId:state.engine==='oc'?'oc':selectedSessionProvider(state),home:homeDir(env),mirrorOpenClaw:!claudeOnly(env,state)});
}
