// Match the production Node shim exactly before intercepting a model process.
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';

const defaultRoot = fileURLToPath(new URL('../../../../', import.meta.url));
export function isTurnRunner(command, args, root = defaultRoot) {
  return command === process.execPath && Array.isArray(args) &&
    args[0] === path.join(root, '.msb/bot/src/providers/shim/run-turn.mjs');
}

/** Use an owned executable peer while keeping the real stdin, pipes, and child lifecycle. */
export function replaceTurnRunner(t, peer) {
  const spawn = childProcess.spawn;
  const mock = t.mock.method(childProcess, 'spawn', (command, args, options) => {
    if (!isTurnRunner(command, args)) throw Error('Unexpected fixture process');
    return spawn(command, [peer, ...args.slice(1)], options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
}
