import test from 'node:test';
import assert from 'node:assert/strict';
import { backupRemoteCommand, RESTART_COMMAND } from '../src/portal/installation-ops.mjs';

test('remote backup command accepts only the backup verbs', () => {
  const command = backupRemoteCommand(['run', 'workspace']);
  assert.match(command, /node \/home\/client\/\.msb\/bot\/src\/backup\/cli\.mjs run workspace$/);
  assert.throws(() => backupRemoteCommand(['run', 'workspace;id']), /Некорректный параметр/);
  assert.match(RESTART_COMMAND, /bot-ctl\.sh restart/);
});

