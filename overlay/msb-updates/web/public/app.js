const errEl = document.getElementById('err');
const instructionEl = document.getElementById('instruction');
const panelEl = document.getElementById('panel');
const scriptEl = document.getElementById('script');
const statusEl = document.getElementById('status');

let sessionToken = null;
let intentId = null;
let pollTimer = null;

const ERRORS = {
  unauthorized: 'Нет доступа. Открой новую ссылку из бота.',
  bad_host: 'Укажи хост',
  bad_user: 'Имя пользователя: латиница, цифры, _ и -.',
  bad_bot_token: 'Нужен токен Telegram-бота, вида 123456:AA....',
  bad_owner: 'ID владельца — целое число Telegram.',
  bad_platform_token: 'Токен площадки не принят.',
  bot_token_refused: 'Это токен бота. Нужен токен площадки.',
  overlay_retired: 'Этот способ установки снят.',
};

function showErr(msg) {
  errEl.textContent = msg || '';
}

function errorText(code) {
  return ERRORS[code] || code || 'Не вышло';
}

async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (sessionToken) headers.authorization = `Bearer ${sessionToken}`;
  if (opts.body && !headers['content-type']) headers['content-type'] = 'application/json';
  const res = await fetch(path, { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(errorText(data.error || res.statusText));
  return data;
}

async function boot() {
  const t = new URLSearchParams(location.search).get('t');
  if (!t) {
    showErr('Открой страницу по одноразовой ссылке из Telegram-бота.');
    return;
  }
  try {
    const redeemed = await api('/v1/auth/web-redeem', {
      method: 'POST',
      body: JSON.stringify({ token: t }),
    });
    sessionToken = redeemed.token;
    history.replaceState({}, '', '/');
    const info = await api('/v1/installer/info');
    instructionEl.textContent = info.instruction;
    instructionEl.classList.remove('hidden');
    panelEl.classList.remove('hidden');
    await loadScript();
    document.getElementById('ssh-user').addEventListener('change', loadScript);
    document.getElementById('btn-hoster').addEventListener('click', createServer);
    document.getElementById('btn-setup').addEventListener('click', () => startSetup(null));
    document.getElementById('btn-migrate').addEventListener('click', () => startSetup('iia'));
  } catch (e) {
    showErr(e.message || String(e));
  }
}

async function loadScript() {
  const user = document.getElementById('ssh-user').value.trim() || 'root';
  const data = await api(`/v1/installer/access-script?user=${encodeURIComponent(user)}`);
  scriptEl.textContent = data.script;
}

async function createServer() {
  showErr('');
  const platformToken = document.getElementById('platform-token').value.trim();
  const botToken = document.getElementById('bot-token').value.trim();
  if (!platformToken || !botToken) {
    showErr('Нужны токен площадки и токен Telegram-бота.');
    return;
  }
  const provider = document.getElementById('provider').value;
  try {
    const data = await api('/v1/install/hoster', {
      method: 'POST',
      body: JSON.stringify({ platform_token: platformToken, bot_token: botToken, provider }),
    });
    document.getElementById('platform-token').value = '';
    document.getElementById('bot-token').value = '';
    watch(data.intent.id);
  } catch (e) {
    showErr(e.message || String(e));
  }
}

async function startSetup(migrateFrom) {
  showErr('');
  const host = document.getElementById('host').value.trim();
  const port = Number(document.getElementById('port').value) || 22;
  const sshUser = document.getElementById('ssh-user').value.trim() || 'root';
  const ownerId = document.getElementById('owner-id').value.trim();
  const botToken = document.getElementById('setup-bot-token').value.trim();
  if (!host) {
    showErr('Укажи хост');
    return;
  }
  if (!migrateFrom && (!ownerId || !botToken)) {
    showErr('Нужны ID владельца и токен Telegram-бота.');
    return;
  }
  try {
    const data = await api('/v1/install/setup', {
      method: 'POST',
      body: JSON.stringify({
        host,
        port,
        ssh_user: sshUser,
        migrate_from: migrateFrom,
        owner_tg_user_id: migrateFrom ? undefined : ownerId,
        bot_token: migrateFrom ? undefined : botToken,
      }),
    });
    document.getElementById('setup-bot-token').value = '';
    watch(data.intent.id);
  } catch (e) {
    showErr(e.message || String(e));
  }
}

function watch(id) {
  intentId = id;
  statusEl.classList.remove('hidden');
  if (pollTimer) clearInterval(pollTimer);
  refreshStatus();
  pollTimer = setInterval(refreshStatus, 3000);
}

async function refreshStatus() {
  if (!intentId) return;
  try {
    const { intent } = await api(`/v1/install/intents/${intentId}`);
    renderStatus(intent);
    if (intent.status === 'done' || intent.status === 'failed') clearInterval(pollTimer);
  } catch (e) {
    showErr(e.message || String(e));
  }
}

function renderStatus(intent) {
  const lines = [
    `Задача: ${intent.id}`,
    `Статус: ${intent.status}`,
    intent.host ? `Хост: ${intent.host}:${intent.port}` : '',
    intent.ssh_user ? `Вход: ${intent.ssh_user}` : '',
    intent.migrate_from === 'iia' ? 'Миграция IIA → MSB' : '',
    intent.error ? `Ошибка: ${intent.error}` : '',
    '',
    'Лог:',
    ...(intent.log || []).slice(-12).map((line) => `• ${line.line}`),
  ].filter(Boolean);
  statusEl.textContent = lines.join('\n');
  let skip = document.getElementById('btn-skip-backup');
  if (intent.status === 'awaiting_backup_confirm') {
    if (!skip) {
      skip = document.createElement('button');
      skip.id = 'btn-skip-backup';
      skip.type = 'button';
      skip.className = 'secondary';
      skip.textContent = 'Продолжить без копии';
      skip.addEventListener('click', skipBackup);
      statusEl.after(skip);
    }
  } else if (skip) {
    skip.remove();
  }
}

async function skipBackup() {
  if (!intentId) return;
  try {
    const { intent } = await api(`/v1/install/intents/${intentId}/skip-backup`, { method: 'POST', body: '{}' });
    renderStatus(intent);
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(refreshStatus, 3000);
  } catch (e) {
    showErr(e.message || String(e));
  }
}

boot();
