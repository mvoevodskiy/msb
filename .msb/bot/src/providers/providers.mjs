/** Реестр CLI-провайдеров поверх Claude Code (без OpenClaw). */

export const PROVIDERS = Object.freeze([
  {
    id: 'claude',
    title: 'Claude Code',
    envKey: 'CLAUDE_CODE_OAUTH_TOKEN',
    /** Claude уже настраивается штатным меню бота. */
    authViaStock: true,
    hint: 'Токен из `claude setup-token` (подписка Max).',
    icon: '👾',
  },
  {
    id: 'cursor',
    /** The prompt of each turn stays in the native session history. */
    sessionKeepsContext: true,
    title: 'Cursor',
    envKey: 'CURSOR_API_KEY',
    authViaStock: false,
    /** Основной вход — `agent login` (подписка Cursor); ключ — запасной путь. */
    authViaNative: true,
    hint:
      'Штатный вход Cursor (`agent login`, ссылка в браузере). Токены в ~/.config/cursor/, в .env не копируются. API-ключ — запасной путь для CI.',
    bin: 'agent',
    icon: '🖱',
  },
  {
    id: 'grok',
    /** The prompt of each turn stays in the native session history. */
    sessionKeepsContext: true,
    title: 'Grok Build',
    envKey: 'XAI_API_KEY',
    authViaStock: false,
    /** Основной вход — `grok login --device-auth` (подписка); ключ — запасной API-путь. */
    authViaNative: true,
    hint:
      'Штатный вход Grok Build (`grok login --device-auth`). Токены в ~/.grok/auth.json, в .env не копируются. XAI_API_KEY — отдельный API-биллинг, не пул подписки.',
    bin: 'grok',
    icon: '⚡',
  },
  {
    id: 'codex',
    /** The prompt of each turn stays in the native session history. */
    sessionKeepsContext: true,
    title: 'Codex',
    envKey: 'CODEX_ACCESS_TOKEN',
    altEnvKeys: ['OPENAI_API_KEY'],
    authViaStock: false,
    /** Основной вход — ChatGPT в ~/.codex/auth.json; секрет в Telegram не просим. */
    authViaNative: true,
    hint:
      'Штатный вход ChatGPT (`codex login` / device code). Токены остаются в ~/.codex/auth.json, в .env бота не копируются. Если команды `codex` нет, CLI ставится без закреплённой версии.',
    bin: 'codex',
    icon: '🧠',
  },
  {
    id: 'qwen',
    /** The prompt of each turn stays in the native session history. */
    sessionKeepsContext: true,
    title: 'Qwen',
    envKey: 'QWEN_API_KEY',
    altEnvKeys: ['DASHSCOPE_API_KEY'],
    authViaStock: false,
    hint: 'Ключ Token Plan (`sk-sp-…`) или DashScope (`sk-…`). CLI и ~/.qwen/settings.json настраиваются сами.',
    bin: 'qwen',
    icon: '🐉',
  },
  {
    id: 'openai',
    title: 'OpenAI-совместимый',
    envKey: 'OPENAI_COMPAT_API_KEY',
    altEnvKeys: ['OPENAI_COMPAT_BASE_URL'],
    authViaStock: false,
    authViaWizard: true,
    noCli: true,
    hint:
      'Любой OpenAI-compatible endpoint: ключ, base URL (…/v1) и имя модели. Подойдут OpenRouter, Groq, Together, локальный vLLM и т.п.',
    icon: '🌐',
  },
]);

export function getProvider(id) {
  return PROVIDERS.find((p) => p.id === id) ?? null;
}

export function isProviderId(id) {
  return PROVIDERS.some((p) => p.id === id);
}

export const DEFAULT_PROVIDER = 'claude';

export function providerButtonLabel(p, { active = false, configured = false } = {}) {
  const missing = p.authViaNative ? ' · нет входа' : ' · нет ключа';
  const mark = active ? ' ✓' : configured ? '' : missing;
  return `${p.icon} ${p.title}${mark}`;
}
