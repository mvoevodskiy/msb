import test from 'node:test';
import assert from 'node:assert/strict';
import {agentOptionsProbe} from './helpers/agent-options.mjs';
import {defaultRoutingDraft} from '../src/projects/routing-save.mjs';
import {routingAgentManual} from '../src/projects/routing-prompt.mjs';
import {PROVIDERS} from '../src/providers/providers.mjs';

for (const {id} of PROVIDERS) {
  test('routing defaults follow the selected provider '+id,()=>{
    const draft=defaultRoutingDraft(PROVIDERS.map(p=>p.id),id);
    for (const row of Object.values(draft.routing.types)) {
      assert.deepEqual(row,{provider:id,model:null,effort:null});
    }
    assert.doesNotMatch(routingAgentManual(),/→ claude/i);
  });
  if (id==='claude') continue;
  test('native Claude preferences cannot leak into '+id,()=>{
    const result=agentOptionsProbe(id,'auto','legacy-private-model','high');
    assert.equal(result.calls.length,1);
    const {provider,args}=result.calls[0];
    assert.equal(provider,id);
    assert.ok(!args.includes('legacy-private-model'));
    assert.ok(!args.includes('--effort'));
  });
}
