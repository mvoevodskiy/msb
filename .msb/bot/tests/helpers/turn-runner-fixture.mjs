// Match the production Node shim exactly before intercepting a model process.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultRoot = fileURLToPath(new URL('../../../../', import.meta.url));
export function isTurnRunner(command, args, root = defaultRoot) {
  return command === process.execPath && Array.isArray(args) &&
    args[0] === path.join(root, '.msb/bot/src/providers/shim/run-turn.mjs');
}
