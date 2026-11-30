import { botRoot } from '../paths.mjs';

// Compaction and this bot's [background runs](../autonomy/scheduler.mjs)
// share a lease. Queued [topic compaction](../telegram/compact-command.mjs)
// can wait for release without changing the scheduler's immediate try path.
const active = globalThis[Symbol.for('msb.agentSessionOperations')] ||= new Map();

export function trySessionOperation(env = process.env) {
  const key = botRoot(env);
  if (active.has(key)) return null;
  const {promise:idle,resolve} = Promise.withResolvers();
  const lease = {idle};
  active.set(key,lease);
  return () => {
    if (active.get(key) !== lease) return;
    active.delete(key);
    resolve();
  };
}

export async function waitForSessionOperation(signal, env = process.env) {
  const key = botRoot(env);
  while (!signal.aborted) {
    const lease = active.get(key);
    if (!lease) return trySessionOperation(env);
    await new Promise(resolve => {
      const done = () => { signal.removeEventListener('abort',done); resolve(); };
      signal.addEventListener('abort',done,{once:true});
      lease.idle.then(done);
    });
  }
  return null;
}
