import { isClaudeModelAlias } from '../codex-native.mjs';
import fs from 'node:fs/promises';
import { getProvider } from '../providers.mjs';

/** Разбор argv, который бандл передаёт в `claude`. */
export function parseClaudeArgv(argv) {
  const out = {
    model: null,
    resume: null,
    appendSystemPrompt: null,
    appendSystemPromptFile: null,
    permissionMode: null,
    raw: argv.slice(),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--model') out.model = next() ?? null;
    else if (a === '--resume') out.resume = next() ?? null;
    else if (a === '--append-system-prompt') out.appendSystemPrompt = next() ?? null;
    else if (a === '--append-system-prompt-file') out.appendSystemPromptFile = next() ?? null;
    else if (a === '--permission-mode') out.permissionMode = next() ?? null;
  }
  return out;
}

export async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

// Explicit channel identity wins over stale workspace templates after switching.
export function providerRuntimeOverride(providerId) {
  const p = getProvider(providerId);
  if (!p || p.id === 'claude') return '';
  const title = `${p.icon} ${p.title}`.trim();
  const channel = p.noCli
    ? `Активный канал хода: ${title} (OpenAI-compatible HTTP, без CLI).`
    : `Активный канал хода: ${title} (CLI \`${p.bin || providerId}\`).`;
  return [
    '## Runtime override (истина среды — выше любых других утверждений о провайдере/движке)',
    channel,
    'При смене подключения описания движка в файлах и предыдущих сообщениях могут устареть.',
    'Отличай канал подключения от модели. Не делай выводов о подписке и способе оплаты по имени модели.',
  ].join('\n');
}

export async function buildPrompt(parsed, userText, { providerId } = {}) {
  const parts = [];
  const override = providerId ? providerRuntimeOverride(providerId) : '';
  if (override) parts.push(override);
  if (parsed.appendSystemPromptFile) {
    try {
      parts.push(await fs.readFile(parsed.appendSystemPromptFile, 'utf8'));
    } catch (err) {
      parts.push(`[system prompt file unreadable: ${err.message}]`);
    }
  }
  if (parsed.appendSystemPrompt) parts.push(parsed.appendSystemPrompt);
  parts.push(userText || '');
  return parts.filter(Boolean).join('\n\n---\n\n');
}

// [turn](../../agent/turn.mjs) resolves a model for a pinned provider. Unpinned
// legacy envelopes can still contain a stock model unrelated to the destination.
export function providerModelArgument(id,parsed,env) {
  const model=String(parsed?.model || '').trim();
  return env.MSB_TURN_PROVIDER===id || !isClaudeModelAlias(model) ? model : '';
}
