import os from 'node:os';
import { loadStore } from './store.mjs';
import { getProvider } from './providers.mjs';

/** Read-only view of existing CLI selection; no second engine state or login probe. */
export async function buildEngineProviderView(state = {}, env = process.env, home = os.homedir()) {
  // MSB_CC_ONLY limits the OS engine, not the CLI provider selected inside it.
  if (env.JARVIS_CC_ONLY === '1') return null;
  const store = await loadStore(env, home);
  const provider = getProvider(store.active);
  const codex = getProvider('codex');
  const disabled = store.disabled || [];
  const activeTitle = state.engine === 'oc' && !disabled.includes('openclaw')
    ? 'OpenClaw'
    : provider && !disabled.includes(provider.id) ? provider.title : 'никого';
  return {
    activeTitle,
    disabled,
    choices: disabled.includes('codex') ? [] : [{
      text: `${codex.icon} ${codex.title}${state.engine !== 'oc' && provider?.id === codex.id ? ' ✓' : ''}`,
      callback_data: 'ext:conn:set:codex',
    }],
  };
}

/** Optional bridge: core without the CLI extension exposes no dead Codex button. */
export function registerEngineProviderView(BotClass, env = process.env) {
  BotClass.prototype[Symbol.for('msb.engineProviderView')] = state => buildEngineProviderView(state, env);
}
