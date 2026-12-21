/**
 * [Launch](../../mcp/launch.mjs) captures names only. Cursor/Grok read approved
 * HTTP headers after ACP initialize, never from model output. See [test](../../../tests/mcp-acp.test.mjs).
 * https://agentclientprotocol.com/protocol/v1/session-setup
 */
import {mcpTemplate} from '../../../shared/mcp-templates.mjs';

export const acpTemplatesSupported = id => id === 'cursor' || id === 'grok';

export async function acpMcpServers(id,init,env) {
  if (!acpTemplatesSupported(id) || env.MSB_TURN_PROVIDER !== id || !env.MSB_TURN_ACP_TEMPLATES ||
      init?.agentCapabilities?.mcpCapabilities?.http !== true) return [];
  const refs = JSON.parse(env.MSB_TURN_ACP_TEMPLATES);
  const {readEnvMap} = await import('../../env/store.mjs');
  const {readOwnerServiceDefaults} = await import('../../../shared/service-env.mjs');
  const {map} = await readEnvMap(env);
  const servers = [];
  for (const {name,key} of refs) {
    const template = mcpTemplate(name);
    if (!template || ![template.key,template.key+'_'+id.toUpperCase()].includes(key)) continue;
    const fallback = key===template.key && !map.has(key) ? await readOwnerServiceDefaults(env,[key]) : {};
    const value = (map.get(key) ?? fallback[key])?.trim();
    if (!value?.startsWith(template.prefix) || /\s/.test(value)) continue;
    servers.push({type:'http',name,url:template.url,
      headers:[{name:template.header,value:(template.bearer?'Bearer ':'')+value}]});
  }
  return servers;
}

// Never surface a peer's echoed session parameters in a Telegram error.
export async function requestAcpSession(rpc,method,params) {
  try { return await rpc.request(method,params); }
  catch (err) {
    if (params.mcpServers.length) throw Error('Не удалось открыть сессию с MCP.');
    throw err;
  }
}
