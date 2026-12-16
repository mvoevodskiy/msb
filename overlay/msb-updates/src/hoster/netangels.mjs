import net from 'node:net';
import { redact } from '../util.mjs';

const API = 'https://api-ms.netangels.ru';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseVm(body) {
  const ip = body?.main_ip || body?.ipv4 || null;
  return {
    serverId: body?.id == null ? '' : String(body.id),
    ipv4: ip ? String(ip) : null,
    status: String(body?.state || ''),
    name: body?.name || '',
  };
}

function vmIsBusy(err) {
  return err?.status === 400 && /блокир|busy|locked/i.test(String(err.message || ''));
}

const NET_CODES = /ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|EHOSTUNREACH|ENETUNREACH|UND_ERR/;

// Сбой сети (fetch failed, сброс соединения, таймаут) или 502/503/504 шлюза — запрос можно повторить, если он безопасен.
export function isNetworkError(err) {
  if (!err) return false;
  if (err.status) return [502, 503, 504].includes(err.status);
  if (err.name === 'AbortError' || err.name === 'TimeoutError') return true;
  const code = String(err.code || err.cause?.code || '');
  return NET_CODES.test(code) || /fetch failed|network|socket hang up|timed? ?out/i.test(String(err.message || ''));
}

// Причина сбоя сети одной строкой: код из err.cause (ECONNRESET, UND_ERR_CONNECT_TIMEOUT, ENOTFOUND…) или имя ошибки.
export function networkCause(err) {
  const code = err?.cause?.code || err?.code || (err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'timeout' : '');
  return String(code || err?.cause?.message || '').slice(0, 80);
}

// Сбой fetch → ошибка с операцией, хостом API и кодом причины: «netangels POST /api/v1/cloud/vms/ @ api-ms.netangels.ru: fetch failed (ECONNRESET)».
// Ошибка остаётся сетевой для isNetworkError (код и текст «fetch failed» сохранены).
export function wrapNetworkError(err, op) {
  if (!err || err.status || err.netangelsWrapped) return err;
  const cause = networkCause(err);
  const base = err.name === 'TimeoutError' || err.name === 'AbortError' ? 'timeout' : (err.message || 'fetch failed');
  const wrapped = new Error('netangels ' + op + ' @ ' + new URL(API).host + ': ' + base + (cause && cause !== base ? ' (' + cause + ')' : ''));
  wrapped.code = err.cause?.code || err.code || (base === 'timeout' ? 'ETIMEDOUT' : undefined);
  wrapped.cause = err;
  wrapped.netangelsWrapped = true;
  return wrapped;
}

// 7 повторов с паузой до 30 с: окно ≈ 2 мин пауз плюс таймауты попыток (при 5 повторах сбой сети ~2 мин валил установку).
export const NETWORK_RETRIES = 7;
export function networkBackoffMs(n) {
  return Math.min(2000 * 2 ** n, 30000);
}

// retryNetwork: повторять при сбое сети. По умолчанию — для GET/DELETE (безопасны и идемпотентны);
// POST повторяется только там, где повтор не создаёт ничего лишнего (вызывающий передаёт true).
async function callApi(fetchImpl, bearer, method, urlPath, body, secrets, sleepImpl = sleep, { retryNetwork = method !== 'POST' } = {}) {
  let last = null;
  let netFails = 0;
  for (let attempt = 0; attempt < 18 + NETWORK_RETRIES; attempt += 1) {
    try {
      return await callApiOnce(fetchImpl, bearer, method, urlPath, body, secrets);
    } catch (err) {
      last = err;
      if (vmIsBusy(err) && attempt < 17) { await sleepImpl(10000); continue; }
      if (retryNetwork && isNetworkError(err) && netFails < NETWORK_RETRIES) {
        await sleepImpl(networkBackoffMs(netFails));
        netFails += 1;
        continue;
      }
      throw err;
    }
  }
  throw last;
}

function vmList(body) {
  for (const key of ['entities', 'results', 'items', 'vms']) if (Array.isArray(body?.[key])) return body[key];
  return Array.isArray(body) ? body : [];
}

// Создание VM без дублей: при сбое сети ответ мог потеряться, а VM — создаться. Прежде чем повторить POST,
// ищем VM с тем же именем (имя уникально: msb-<intent>); нашлась — берём её. Список недоступен — не повторяем.
async function createVmNoDuplicate(fetchImpl, bearer, name, payload, secrets, sleepImpl) {
  for (let n = 0; ; n += 1) {
    try {
      return await callApi(fetchImpl, bearer, 'POST', '/api/v1/cloud/vms/', payload, secrets, sleepImpl, { retryNetwork: false });
    } catch (err) {
      if (!isNetworkError(err) || n >= NETWORK_RETRIES - 1) throw err;
      await sleepImpl(networkBackoffMs(n));
      let existing;
      try {
        const list = await callApi(fetchImpl, bearer, 'GET', '/api/v1/cloud/vms/', null, secrets, sleepImpl);
        existing = vmList(list).find((vm) => vm?.name === name);
      } catch {
        throw err;
      }
      if (existing) return existing;
    }
  }
}

async function callApiOnce(fetchImpl, bearer, method, urlPath, body, secrets) {
  let res;
  try {
    res = await fetchImpl(`${API}${urlPath}`, {
    method,
    signal: AbortSignal.timeout(60000),
    headers: {
      Authorization: `Bearer ${bearer}`,
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    throw wrapNetworkError(err, method + ' ' + urlPath);
  }
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok) {
    const err = new Error(redact(`netangels ${res.status} ${urlPath}: ${text.slice(0, 300)}`, secrets));
    err.status = res.status;
    throw err;
  }
  return json || {};
}

export async function exchangeNetangelsToken(apiKey, fetchImpl = globalThis.fetch, sleepImpl = sleep) {
  // Обмен ключа на токен ничего не создаёт — при сбое сети повторяем.
  for (let n = 0; ; n += 1) {
    try {
      return await exchangeOnce(apiKey, fetchImpl);
    } catch (err) {
      if (!isNetworkError(err) || n >= NETWORK_RETRIES) throw err;
      await sleepImpl(networkBackoffMs(n));
    }
  }
}

async function exchangeOnce(apiKey, fetchImpl) {
  let res;
  try {
    res = await fetchImpl(`${API}/api/v1/account/token/`, {
      method: 'POST',
      signal: AbortSignal.timeout(30000),
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ api_key: apiKey }),
    });
  } catch (err) {
    throw wrapNetworkError(err, 'token');
  }
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(redact(`netangels token ${res.status}: ${text.slice(0, 200)}`, [apiKey]));
    err.status = res.status;
    throw err;
  }
  const json = JSON.parse(text);
  const token = json.token || json.access_token || json.key || '';
  if (!token) throw new Error('netangels token missing');
  return token;
}

function probeTcp(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

export async function createNetangelsServer({
  token,
  name,
  publicKey,
  tariff = 'start_3',
  image = 'img_debian-bookworm',
  diskSize = 10,
  fetchImpl = globalThis.fetch,
  sleepImpl = sleep,
  probePort = probeTcp,
  onServer,
  timeoutMs = 240000,
  sshTimeoutMs = 120000,
  pollMs = 5000,
}) {
  const secrets = [token];
  const bearer = await exchangeNetangelsToken(token, fetchImpl, sleepImpl);
  secrets.push(bearer);
  const created = await createVmNoDuplicate(fetchImpl, bearer, name, {
    name,
    tariff,
    disk_size: diskSize,
    image,
    ipv4_count: 1,
    ipv6_count: 0,
    protected_ipv4_count: 0,
    bandwidth: 0,
    is_backup_enabled: false,
    enable_lan: false,
    key_name: 'msb-installer',
    key_value: publicKey,
  }, secrets, sleepImpl);
  let server = parseVm(created);
  if (onServer) await onServer(server);
  const deadline = Date.now() + timeoutMs;
  while (server.status !== 'Active' && Date.now() < deadline) {
    if (/error|fail/i.test(server.status)) {
      throw new Error(`netangels state ${server.status}`);
    }
    await sleepImpl(pollMs);
    const body = await callApi(fetchImpl, bearer, 'GET', `/api/v1/cloud/vms/${server.serverId}/`, null, secrets, sleepImpl);
    server = parseVm(body);
    if (onServer) await onServer(server);
  }
  if (server.status !== 'Active' || !server.ipv4) {
    throw new Error('netangels vm not active');
  }
  try {
    await callApi(fetchImpl, bearer, 'POST', `/api/v1/cloud/vms/${server.serverId}/ssh/create/`, {
      key: publicKey,
      name: 'msb-installer',
    }, secrets, sleepImpl, { retryNetwork: true });
  } catch (err) {
    if (err.status !== 400 && err.status !== 409) throw err;
  }
  const sshDeadline = Date.now() + sshTimeoutMs;
  let open = false;
  while (Date.now() < sshDeadline) {
    open = await probePort(server.ipv4, 22, 4000);
    if (open) break;
    await sleepImpl(pollMs);
  }
  if (!open) throw new Error('netangels ssh port closed');
  return server;
}

export async function getNetangelsServer({ token, serverId, fetchImpl = globalThis.fetch }) {
  const bearer = await exchangeNetangelsToken(token, fetchImpl);
  const body = await callApi(
    fetchImpl,
    bearer,
    'GET',
    `/api/v1/cloud/vms/${serverId}/`,
    null,
    [token, bearer],
  );
  return parseVm(body);
}

export async function deleteNetangelsServer({ token, serverId, fetchImpl = globalThis.fetch }) {
  const bearer = await exchangeNetangelsToken(token, fetchImpl);
  try {
    await callApi(
      fetchImpl,
      bearer,
      'DELETE',
      `/api/v1/cloud/vms/${serverId}/`,
      { archived: false },
      [token, bearer],
    );
  } catch (err) {
    if (err.status !== 404) throw err;
  }
}

export async function changeNetangelsTariff({ token, serverId, tariff, fetchImpl = globalThis.fetch }) {
  const bearer = await exchangeNetangelsToken(token, fetchImpl);
  await callApi(
    fetchImpl,
    bearer,
    'POST',
    `/api/v1/cloud/vms/${serverId}/change-tariff/`,
    { tariff },
    [token, bearer],
    sleep,
    { retryNetwork: true },
  );
}

// Выключение и включение ВМ (решение В5: наш сервер выключается через 48 ч после конца оплаты, не удаляется).
// stop и start идемпотентны, поэтому повтор при сбое сети разрешён; занятая ВМ ждёт 10 с — как у остальных вызовов.
// 404 пробрасывается: вызывающий ставит server_gone. Состояние ВМ — getNetangelsServer (status: Active/Stopped/…).
async function powerNetangelsServer(action, { token, serverId, fetchImpl = globalThis.fetch, sleepImpl = sleep }) {
  const bearer = await exchangeNetangelsToken(token, fetchImpl, sleepImpl);
  const body = await callApi(
    fetchImpl,
    bearer,
    'POST',
    `/api/v1/cloud/vms/${serverId}/${action}/`,
    null,
    [token, bearer],
    sleepImpl,
    { retryNetwork: true },
  );
  return parseVm(body);
}

export function stopNetangelsServer(options) {
  return powerNetangelsServer('stop', options);
}

export function startNetangelsServer(options) {
  return powerNetangelsServer('start', options);
}

export async function readRemoteMemoryMb(runner, host, port) {
  const run = await runner.run(host, {
    port,
    user: 'root',
    command: "awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo",
    timeoutMs: 20000,
  });
  if (!run.ok) return 0;
  return Number(String(run.stdout).trim()) || 0;
}

// MemTotal в /proc/meminfo меньше номинала тарифа: ядро и прошивка резервируют часть памяти
// (у start_3 на 4 ГБ видно 4011 МБ). Порог — 95% от требуемого номинала.
export function memoryFloorMb(minMb) {
  const n = Number(minMb);
  return Number.isFinite(n) && n > 0 ? Math.floor(n * 0.95) : n;
}

export async function fitNetangelsMemory({
  token,
  serverId,
  ladder,
  minMb,
  readMb,
  waitReady,
  fetchImpl,
  retries = 4,
  retryMs = 5000,
}) {
  // 0 — память не прочитана (SSH ещё не готов): это не повод менять тариф на дорогой.
  let mb = await readMb();
  for (let i = 0; mb <= 0 && i < retries; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, retryMs));
    mb = await readMb();
  }
  if (mb <= 0) return mb;
  for (const tariff of ladder) {
    if (mb >= minMb) return mb;
    await changeNetangelsTariff({ token, serverId, tariff, fetchImpl });
    if (waitReady) await waitReady(mb);
    const next = await readMb();
    if (next > 0) mb = next;
  }
  return mb;
}
