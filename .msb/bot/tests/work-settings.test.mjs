/** Commit policy: structured owner setting with a per-project override, one deterministic prompt line. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyCommitPolicy, commitPolicyLine, COMMIT_POLICIES, resolveCommitPolicy } from '../src/agent/work-settings.mjs';
import { gitProtocolPrompt } from '../src/agent/work-protocol.mjs';
import { workSettingsScreen } from '../src/telegram/screens/work.mjs';

const PROVIDER_WORDS = /claude|codex|cursor|grok|qwen|openai|gpt|gemini/i;

test('policy resolves project override → owner default → on-request', () => {
  assert.equal(resolveCommitPolicy({}), 'on-request');
  assert.equal(resolveCommitPolicy({ commitPolicy: 'per-step' }), 'per-step');
  const s = { commitPolicy: 'per-step', activeProject: 'site', projectSettings: { site: { commitPolicy: 'end-of-task' } } };
  assert.equal(resolveCommitPolicy(s), 'end-of-task');
  assert.equal(resolveCommitPolicy({ ...s, activeProject: 'other' }), 'per-step');
  assert.equal(resolveCommitPolicy({ commitPolicy: 'bogus' }), 'on-request');
});

test('apply: owner default, project override and inherit', () => {
  const s = applyCommitPolicy({}, 'per-step');
  assert.equal(s.commitPolicy, 'per-step');
  applyCommitPolicy(s, 'end-of-task', 'p');
  assert.deepEqual(s.projectSettings, { p: { commitPolicy: 'end-of-task' } });
  applyCommitPolicy(s, null, 'p');
  assert.deepEqual(s.projectSettings, {});
  applyCommitPolicy(s, 'nope');
  assert.equal('commitPolicy' in s, false);
});

test('git block has exactly one policy line, universal wording', () => {
  const lines = COMMIT_POLICIES.map(commitPolicyLine);
  assert.equal(new Set(lines).size, 3);
  for (const id of COMMIT_POLICIES) {
    const text = gitProtocolPrompt('/r', { commitPolicy: id });
    assert.equal(lines.filter(line => text.includes(line)).length, 1, id);
    assert.doesNotMatch(text, PROVIDER_WORDS);
    assert.match(text, /только по прямому поручению/);
  }
});

test('settings screen marks the active choice and offers a project override only with a project', () => {
  const plain = workSettingsScreen({ commitPolicy: 'per-step' });
  const buttons = plain.keyboard.inline_keyboard.flat().map(b => b.callback_data);
  assert.ok(buttons.includes('settings:work:cp:end-of-task'));
  assert.equal(buttons.some(b => b.startsWith('settings:work:pcp:')), false);
  const withProject = workSettingsScreen({ activeProject: 'p', projectSettings: { p: { commitPolicy: 'end-of-task' } } });
  const pb = withProject.keyboard.inline_keyboard.flat().map(b => b.callback_data);
  assert.ok(pb.includes('settings:work:pcp:inherit'));
  for (const b of pb) assert.ok(Buffer.byteLength(b) <= 64, b);
});
