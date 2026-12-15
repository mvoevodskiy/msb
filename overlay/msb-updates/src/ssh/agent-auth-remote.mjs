// SSH-сценарии хранилища авторизаций агентов на сервере установки.
// install — кладёт файлы каталога в HOME пользователя установки (client или место s<id>): 0700/0600,
// владелец — пользователь установки; так авторизация общая для всех ботов установки (у них один HOME).
// pull — останавливает ботов (чтобы не обновили токены после чтения) и печатает файлы одной строкой
// MSB_AUTH_BUNDLE <base64 JSON>. wipe — удаляет файлы учётных данных и сессии агентов.
// Данные идут только через stdin SSH; в журнал и в ответы API не попадают.
// Проверка: tests/agent-auth.test.mjs.

import { AGENT_AUTH, agentOf } from '../pools/agent-auth.mjs';

export function seatHome(seatUser) {
  const user = String(seatUser || '');
  if (!user || user === 'client') return { home: '/home/client', user: 'client', seat: '' };
  if (!/^[a-z][a-z0-9]{0,31}$/.test(user) || user === 'root' || user === 'msb-admin') throw new Error('bad seat');
  return { home: '/home/' + user, user, seat: user };
}

function stopBotsShell(seat) {
  if (seat) return "systemctl stop 'msb-seat@" + seat + "' || true\n";
  return "systemctl stop 'msb-bot@*' || true\n";
}

function payload(data) {
  return Buffer.from(JSON.stringify(data)).toString('base64');
}

const INSTALL_PY = String.raw`
uid = gid = None
if USER:
    pw = pwd.getpwnam(USER)
    uid, gid = pw.pw_uid, pw.pw_gid
root = os.path.realpath(HOME)
def own(p, mode):
    os.chmod(p, mode)
    if uid is not None:
        os.chown(p, uid, gid)
for item in DATA:
    rel = item['path']
    if rel.startswith('/') or '..' in rel.split('/'):
        raise SystemExit('bad path')
    target = os.path.join(root, rel)
    cur = root
    for part in rel.split('/')[:-1]:
        cur = os.path.join(cur, part)
        if not os.path.isdir(cur):
            os.mkdir(cur, 0o700)
            own(cur, 0o700)
    body = base64.b64decode(item['b64'])
    if item.get('merge') and os.path.isfile(target):
        try:
            old = json.load(open(target))
        except Exception:
            old = {}
        new = json.loads(body)
        for key in item['merge']:
            if key in new:
                old[key] = new[key]
        body = (json.dumps(old, indent=2) + '\n').encode()
    tmp = target + '.msb-tmp'
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'wb') as fh:
        fh.write(body)
    own(tmp, 0o600)
    os.replace(tmp, target)
print('MSB_AUTH_SET', len(DATA))
PY
`;

const PULL_PY = String.raw`
out = []
for rel in PATHS:
    p = os.path.join(HOME, rel)
    if os.path.isfile(p) and not os.path.islink(p):
        out.append({'path': rel, 'content_b64': base64.b64encode(open(p, 'rb').read()).decode()})
print('MSB_AUTH_BUNDLE ' + base64.b64encode(json.dumps(out).encode()).decode())
PY
`;

const WIPE_PY = String.raw`
for rel in PATHS:
    p = os.path.join(HOME, rel)
    if os.path.islink(p) or os.path.isfile(p):
        os.unlink(p)
    elif os.path.isdir(p):
        shutil.rmtree(p, ignore_errors=True)
print('MSB_AUTH_WIPED')
PY
`;

/** files: [{path, content_b64, merge?: string[]}]. home/user — для тестов на локальном каталоге. */
export function buildAuthInstallScript({ seatUser, files, home: homeOverride, user: userOverride } = {}) {
  const target = seatHome(seatUser);
  const home = homeOverride || target.home;
  const user = userOverride === undefined ? target.user : userOverride;
  const items = (files || []).map((file) => ({ path: String(file.path), b64: String(file.content_b64), merge: file.merge || null }));
  return '#!/bin/bash\nset -euo pipefail\npython3 - <<\'PY\'\nimport base64, json, os, pwd\n'
    + 'HOME = ' + JSON.stringify(home) + '\n'
    + 'USER = ' + JSON.stringify(user || '') + '\n'
    + 'DATA = json.loads(base64.b64decode(' + JSON.stringify(payload(items)) + '))\n'
    + INSTALL_PY;
}

/** Читает файлы учётных данных агентов; перед чтением останавливает ботов установки. */
export function buildAuthPullScript({ seatUser, agents, home: homeOverride, stopBots = true } = {}) {
  const target = seatHome(seatUser);
  const home = homeOverride || target.home;
  const paths = [...new Set((agents || []).flatMap((agent) => AGENT_AUTH[agentOf(agent)].files))];
  return '#!/bin/bash\nset -euo pipefail\n' + (stopBots ? stopBotsShell(target.seat) : '')
    + 'python3 - <<\'PY\'\nimport base64, json, os\n'
    + 'HOME = ' + JSON.stringify(home) + '\n'
    + 'PATHS = ' + JSON.stringify(paths) + '\n'
    + PULL_PY;
}

/** Удаляет файлы учётных данных и каталоги сессий агентов у пользователя установки. */
export function buildAuthWipeScript({ seatUser, agents, home: homeOverride } = {}) {
  const target = seatHome(seatUser);
  const home = homeOverride || target.home;
  const names = (agents || []).map(agentOf);
  const paths = [...new Set(names.flatMap((agent) => [...AGENT_AUTH[agent].files, ...AGENT_AUTH[agent].sessions]))];
  return '#!/bin/bash\nset -euo pipefail\npython3 - <<\'PY\'\nimport os, shutil\n'
    + 'HOME = ' + JSON.stringify(home) + '\n'
    + 'PATHS = ' + JSON.stringify(paths) + '\n'
    + WIPE_PY;
}

export function parseAuthBundle(stdout) {
  const line = String(stdout || '').split('\n').find((item) => item.startsWith('MSB_AUTH_BUNDLE '));
  if (!line) return null;
  try {
    const rows = JSON.parse(Buffer.from(line.slice('MSB_AUTH_BUNDLE '.length).trim(), 'base64').toString('utf8'));
    return Array.isArray(rows) ? rows : null;
  } catch {
    return null;
  }
}

/** Доставка уже назначенных каталогов на сервер. run(script) → {ok, stdout}. */
export async function deliverAuthSlots({ store, slots, seatUser, run, host }) {
  const files = [];
  for (const slot of slots) {
    const full = await store.bundle(slot.id);
    const merge = AGENT_AUTH[full.agent].merge || {};
    for (const file of full.files) files.push({ ...file, merge: merge[file.path] || null });
  }
  let script;
  try {
    script = buildAuthInstallScript({ seatUser, files });
  } catch {
    return { ok: false, error: 'bad_seat' };
  }
  const result = await run(script);
  if (!result?.ok || !String(result.stdout || '').includes('MSB_AUTH_SET')) return { ok: false, error: 'agent_auth_delivery_failed' };
  for (const slot of slots) await store.markDelivered(slot.id, { host });
  return { ok: true, delivered: slots.map((slot) => slot.id) };
}

/**
 * Возврат каталогов установки в хранилище: чтение с сервера → запись в каталог → очистка сервера.
 * Не удалось прочитать: force — каталог dirty (копия от входа остаётся), иначе ошибка и сервер не трогаем.
 */
export async function pullAuthSlots({ store, installationId, seatUser, run, force = false }) {
  const slots = await store.assignedTo(installationId);
  if (!slots.length) return { ok: true, returned: [], dirty: [] };
  const delivered = slots.filter((slot) => slot.delivered_at);
  const returned = [];
  const dirty = [];
  for (const slot of slots.filter((item) => !item.delivered_at)) {
    await store.giveBack(slot.id, null);
    returned.push(slot.id);
  }
  if (!delivered.length) return { ok: true, returned, dirty };
  const agents = [...new Set(delivered.map((slot) => slot.agent))];
  let bundle = null;
  if (run) {
    try {
      const result = await run(buildAuthPullScript({ seatUser, agents }));
      bundle = result?.ok ? parseAuthBundle(result.stdout) : null;
    } catch {
      bundle = null;
    }
  }
  if (!bundle) {
    if (!force) return { ok: false, error: 'auth_pull_failed', returned, dirty };
    for (const slot of delivered) {
      await store.markDirty(slot.id, 'auth_pull_failed');
      dirty.push(slot.id);
    }
    return { ok: true, returned, dirty };
  }
  for (const slot of delivered) {
    const mine = bundle.filter((file) => AGENT_AUTH[slot.agent].files.includes(file.path));
    try {
      await store.giveBack(slot.id, mine);
      returned.push(slot.id);
    } catch {
      if (!force) return { ok: false, error: 'auth_pull_incomplete', returned, dirty };
      await store.markDirty(slot.id, 'auth_pull_incomplete');
      dirty.push(slot.id);
    }
  }
  try {
    await run(buildAuthWipeScript({ seatUser, agents }));
  } catch { /* каталог уже в хранилище; сервер удаляется или освобождается */ }
  return { ok: true, returned, dirty };
}
