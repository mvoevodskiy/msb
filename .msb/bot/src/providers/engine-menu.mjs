import os from 'node:os';
import { loadStore } from './store.mjs';
import { getProvider, PROVIDERS } from './providers.mjs';

/** Read-only view of existing CLI selection; no second engine state or login probe. */
export async function buildEngineProviderView(state = {}, env = process.env, home = os.homedir()) {
  // MSB_CC_ONLY limits the OS engine, not the CLI provider selected inside it.
  if (env.JARVIS_CC_ONLY === '1') return null;
  const store = await loadStore(env, home);
  const provider = getProvider(store.active);
  // Claude has a core row. Reuse the connection handler in integration/callbacks.mjs.
  const shortcuts = PROVIDERS.filter(p => !p.authViaStock);
  const disabled = store.disabled || [];
  const activeTitle = state.engine === 'oc' && !disabled.includes('openclaw')
    ? 'OpenClaw'
    : provider && !disabled.includes(provider.id) ? provider.title : 'никого';
  return {
    activeTitle,
    disabled,
    choices: shortcuts.filter(p => !disabled.includes(p.id))
      .sort((a,b) => Number(b.id === 'codex') - Number(a.id === 'codex'))
      .map(p => ({
        text: `${p.icon} ${p.title}${state.engine !== 'oc' && provider?.id === p.id ? ' ✓' : ''}`,
        callback_data: `ext:conn:set:${p.id}`,
      })),
  };
}

/** Optional bridge: core without the CLI extension exposes no dead Codex button. */
export function registerEngineProviderView(BotClass, env = process.env) {
  BotClass.prototype[Symbol.for('msb.engineProviderView')] = state => buildEngineProviderView(state, env);
}
