import path from 'node:path';
import os from 'node:os';

function env(name, fallback = '') {
  const v = process.env[name];
  return v == null || v === '' ? fallback : v;
}

function cleanUrl(value) {
  return String(value || '').trim().replace(/\/$/, '');
}

// Песочница включена, пока TBANK_SANDBOX не равен false.
// Боевой терминал в этом режиме не подставляется, даже если он записан рядом.
export function tbankFromEnv(envMap) {
  const liveId = String(envMap.TBANK_TERMINAL_ID || '').trim();
  const livePassword = String(envMap.TBANK_PASSWORD || '');
  const sandboxId = String(envMap.TBANK_SANDBOX_TERMINAL_ID || '').trim();
  const sandboxPassword = String(envMap.TBANK_SANDBOX_PASSWORD || '');
  const sandbox = envMap.TBANK_SANDBOX !== 'false';
  if (sandbox) {
    if (sandboxId && sandboxPassword) {
      return { terminalId: sandboxId, password: sandboxPassword, sandbox: true };
    }
    if (liveId.endsWith('DEMO')) {
      return { terminalId: liveId, password: livePassword, sandbox: true };
    }
    return { terminalId: '', password: '', sandbox: true };
  }
  if (!liveId || liveId.endsWith('DEMO')) {
    return { terminalId: liveId, password: livePassword, sandbox: true };
  }
  return { terminalId: liveId, password: livePassword, sandbox: false };
}

export function loadConfig(envMap = process.env) {
  const dataDir = envMap.MSB_UPDATES_DATA || path.join(os.homedir(), 'msb-updates-data');
  const port = Number(envMap.PORT || envMap.MSB_UPDATES_PORT || 8787);
  const publicBaseUrl = cleanUrl(envMap.PUBLIC_BASE_URL);
  const baseUrl = publicBaseUrl || `http://127.0.0.1:${port}`;
  const updatesBaseUrl = cleanUrl(envMap.UPDATES_BASE_URL) || baseUrl;
  const accessPolicy = String(envMap.ACCESS_POLICY || 'open').trim() || 'open';
  if (accessPolicy !== 'open' && accessPolicy !== 'restricted') {
    throw new Error(`ACCESS_POLICY must be open or restricted, got ${accessPolicy}`);
  }
  const adminIds = String(envMap.INSTALLER_ADMIN_TG_IDS || '')
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => Number(s))
    .filter((n) => Number.isFinite(n));
  const egressIps = String(envMap.HUB_EGRESS_IPS || '')
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    dataDir,
    port,
    publicBaseUrl,
    baseUrl,
    updatesBaseUrl,
    accessPolicy,
    databaseUrl: String(envMap.PORTAL_DATABASE_URL || '').trim(),
    adminIds,
    egressIps,
    portalServiceToken: String(envMap.PORTAL_SERVICE_TOKEN || ''),
    siteHost: String(envMap.SITE_HOST || 'aide.win').trim(),
    kzHost: String(envMap.KZ_HOST || '5.180.46.94').trim(),
    tbank: tbankFromEnv(envMap),
    // Чек 54-ФЗ в Init, когда известна почта. По умолчанию ИП на УСН «доходы», без НДС.
    tbankReceipt: {
      enabled: envMap.TBANK_RECEIPT !== 'false',
      taxation: String(envMap.TBANK_TAXATION || 'usn_income').trim(),
      tax: String(envMap.TBANK_VAT || 'none').trim(),
    },
    // Площадка пула «Максимума»: машина создаётся под клиента по этому токену (POOL_PLATFORM_MODE replace|fallback).
    poolPlatform: {
      provider: String(envMap.POOL_PLATFORM_PROVIDER || '').trim(),
      token: String(envMap.POOL_PLATFORM_TOKEN || '').trim(),
      mode: String(envMap.POOL_PLATFORM_MODE || 'replace').trim(),
    },
    // Хранилище авторизаций агентов: какие агенты получает каждый новый сервер «Максимума» (cursor,grok,codex,claude).
    // Пусто — выдача выключена, заказы идут как раньше.
    agentAuthAgents: String(envMap.AGENT_AUTH_AGENTS || '').split(',').map((item) => item.trim().toLowerCase()).filter(Boolean),
    // Уведомления владельцу (пустое хранилище авторизаций и т.п.) через TG_CRM_BOT.
    ownerAlert: {
      chatId: String(envMap.OWNER_ALERT_CHAT_ID || '').trim(),
      threadId: String(envMap.OWNER_ALERT_THREAD_ID || '').trim(),
    },
    botToken: envMap.INSTALLER_BOT_TOKEN || '',
    webhookSecret: envMap.TELEGRAM_WEBHOOK_SECRET || '',
    supportBotToken: envMap.SUPPORT_BOT_TOKEN || '',
    supportWebhookSecret: envMap.SUPPORT_WEBHOOK_SECRET || '',
    crmBotToken: envMap.TG_CRM_BOT || '',
    crmWebhookSecret: envMap.TG_CRM_WEBHOOK_SECRET || '',
    botMode: envMap.BOT_MODE || (envMap.PUBLIC_BASE_URL ? 'webhook' : 'polling'),
    defaultSshUser: envMap.MSB_SSH_USER || 'client',
    sshStrictHostKey: envMap.MSB_SSH_STRICT !== '0',
    hoster: {
      provider: envMap.HOSTER_PROVIDER || 'netangels',
      serverType: envMap.HOSTER_SERVER_TYPE || 'cpx22',
      image: envMap.HOSTER_IMAGE || 'ubuntu-24.04',
      location: envMap.HOSTER_LOCATION || 'fsn1',
      digitaloceanSize: envMap.HOSTER_DO_SIZE || 's-2vcpu-4gb',
      digitaloceanRegion: envMap.HOSTER_DO_REGION || 'fra1',
      digitaloceanImage: envMap.HOSTER_DO_IMAGE || 'ubuntu-24-04-x64',
      netangelsTariff: envMap.NETANGELS_TARIFF || 'start_2',
      netangelsImage: envMap.NETANGELS_IMAGE || 'img_debian-bookworm',
      netangelsDisk: Number(envMap.NETANGELS_DISK || 10),
      netangelsMinMemoryMb: Number(envMap.NETANGELS_MIN_MEMORY_MB || 1400),
      netangelsUpgrade: envMap.NETANGELS_UPGRADE || 'start_3,start_4',
      telegram: {
        endpoint: envMap.NETANGELS_TG_WG_ENDPOINT || '',
        publicKey: envMap.NETANGELS_TG_WG_PUBKEY || '',
        address: envMap.NETANGELS_TG_WG_ADDRESS || '',
        privateKey: envMap.NETANGELS_TG_WG_PRIVATE_KEY || '',
        allowedIps: envMap.NETANGELS_TG_WG_ALLOWED
          || '149.154.160.0/20,91.108.4.0/22,91.108.8.0/22,91.108.12.0/22,91.108.16.0/22,91.108.56.0/22',
        forward: envMap.NETANGELS_TG_FORWARD || '',
        forwardSsh: envMap.NETANGELS_TG_FORWARD_SSH || '',
      },
    },
  };
}

export function isInstallerAdmin(adminIds, userId) {
  const id = Number(userId);
  if (!Array.isArray(adminIds) || !adminIds.length || !Number.isFinite(id)) return false;
  return adminIds.includes(id);
}
