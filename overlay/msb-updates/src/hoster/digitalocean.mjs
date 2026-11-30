// Сервер DigitalOcean для клиента не из России. Живой ключ сюда не зашит.
// Вход: токен аккаунта и размер из конфига. Выход: id и публичный IPv4.
// Проверка: tests/digitalocean.test.mjs.

import { redact } from '../util.mjs';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function ipv4Of(droplet) {
  const nets = droplet?.networks?.v4 || [];
  const pub = nets.find((item) => item.type === 'public') || nets[0];
  return pub?.ip_address || null;
}

export async function createDigitalOceanServer({
  token,
  name,
  publicKey,
  size,
  image,
  region,
  fetchImpl = globalThis.fetch,
  sleepImpl = sleep,
  onServer,
}) {
  const headers = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
  };

  async function api(method, pathname, body) {
    let res;
    try {
      res = await fetchImpl(`https://api.digitalocean.com/v2${pathname}`, {
        method,
        headers,
        body: body == null ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      throw Object.assign(new Error(redact(err.message, [token])), { code: 'hoster_unreachable' });
    }
    if (res.status === 204) return {};
    let data;
    try {
      data = await res.json();
    } catch (err) {
      throw Object.assign(new Error(redact(err.message || 'body', [token])), { code: 'hoster_unreachable' });
    }
    if (!res.ok) {
      throw Object.assign(new Error(redact(data?.message || `digitalocean ${res.status}`, [token])), {
        status: res.status,
        code: 'hoster_error',
      });
    }
    return data;
  }

  let keyId;
  try {
    const created = await api('POST', '/account/keys', {
      name: 'msb-updates-hub',
      public_key: publicKey,
    });
    keyId = created.ssh_key.id;
  } catch (err) {
    if (err.status !== 422) throw err;
    const list = await api('GET', '/account/keys?per_page=50');
    const found = (list.ssh_keys || []).find((item) => String(item.public_key || '').trim() === publicKey.trim());
    if (!found) throw err;
    keyId = found.id;
  }

  const created = await api('POST', '/droplets', {
    name,
    region,
    size,
    image,
    ssh_keys: [keyId],
    ipv6: false,
  });
  let droplet = created.droplet;
  if (!droplet?.id) throw Object.assign(new Error('hoster_unreachable'), { code: 'hoster_unreachable' });
  if (onServer) {
    await onServer({
      serverId: droplet.id,
      ipv4: ipv4Of(droplet),
      name: droplet.name,
      status: droplet.status,
    });
  }
  for (let i = 0; i < 36 && droplet.status !== 'active'; i += 1) {
    await sleepImpl(5000);
    const got = await api('GET', `/droplets/${droplet.id}`);
    droplet = got.droplet;
    if (!droplet?.id) throw Object.assign(new Error('hoster_unreachable'), { code: 'hoster_unreachable' });
  }
  const ipv4 = ipv4Of(droplet);
  if (!ipv4) throw Object.assign(new Error('no ipv4'), { code: 'no_ipv4' });
  return { serverId: droplet.id, ipv4, status: droplet.status, name: droplet.name };
}

export async function deleteDigitalOceanServer({ token, serverId, fetchImpl = globalThis.fetch }) {
  const res = await fetchImpl(`https://api.digitalocean.com/v2/droplets/${serverId}`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${token}` },
  });
  if (res.status === 404 || res.status === 204) return;
  let data = {};
  try {
    data = await res.json();
  } catch (err) {
    throw Object.assign(new Error(redact(err.message || 'body', [token])), { code: 'hoster_unreachable' });
  }
  if (!res.ok) {
    throw Object.assign(new Error(redact(data?.message || `digitalocean ${res.status}`, [token])), {
      status: res.status,
      code: 'hoster_error',
    });
  }
}

export async function getDigitalOceanServer({ token, serverId, fetchImpl = globalThis.fetch }) {
  const res = await fetchImpl(`https://api.digitalocean.com/v2/droplets/${serverId}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  let data;
  try {
    data = await res.json();
  } catch (err) {
    throw Object.assign(new Error(redact(err.message || 'body', [token])), { code: 'hoster_unreachable' });
  }
  if (!res.ok) {
    throw Object.assign(new Error(redact(data?.message || `digitalocean ${res.status}`, [token])), {
      status: res.status,
      code: 'hoster_error',
    });
  }
  const droplet = data.droplet;
  return {
    serverId: droplet.id,
    ipv4: ipv4Of(droplet),
    status: droplet.status,
    name: droplet.name,
  };
}
