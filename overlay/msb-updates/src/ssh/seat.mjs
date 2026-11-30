// Отдельная установка на общей машине: свой пользователь, дом и предел.
// root, msb-admin и client сюда не подходят. Обычная машина остаётся на client.
// Проверка: tests/seat.test.mjs.

const RESERVED = new Set(['root', 'msb-admin', 'client']);

export function seatAccount(installationId) {
  const raw = String(installationId || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const body = (raw.replace(/^[0-9]+/, '') || 'box').slice(0, 24);
  let user = `s${body}`.slice(0, 32);
  if (!/^[a-z][a-z0-9]{0,31}$/.test(user) || RESERVED.has(user)) user = `sbox${raw.slice(0, 8) || '0'}`;
  return { user, home: `/home/${user}` };
}

export function buildSeatScript({ user, memoryMb, diskGb }) {
  if (!/^[a-z][a-z0-9]{0,31}$/.test(String(user || '')) || RESERVED.has(user)) {
    throw Object.assign(new Error('bad seat'), { code: 'bad_seat' });
  }
  const memory = Number(memoryMb);
  const disk = Number(diskGb);
  if (!Number.isInteger(memory) || memory < 1 || !Number.isInteger(disk) || disk < 1) {
    throw Object.assign(new Error('bad seat limit'), { code: 'bad_seat' });
  }
  return `#!/bin/bash
set -euo pipefail
SEAT='${user}'
if [ "$SEAT" = root ] || [ "$SEAT" = msb-admin ] || [ "$SEAT" = client ]; then
  echo MSB_SEAT_RESERVED
  exit 1
fi
id "$SEAT" >/dev/null 2>&1 || useradd --create-home --shell /bin/bash "$SEAT"
install -d -m 700 -o "$SEAT" -g "$SEAT" "/home/$SEAT/.msb"
install -d -m 755 /etc/msb/seats /etc/systemd/system
cat > /etc/systemd/system/msb-seat@.service <<'UNIT'
[Unit]
Description=MSB seat %i
[Service]
Type=simple
User=%i
Environment=HOME=/home/%i
WorkingDirectory=/home/%i/.msb/bots/default/cwd
EnvironmentFile=/home/%i/.msb/bots/default/.env
ExecStart=/usr/bin/node /home/%i/.msb/bot/index.js
Restart=always
UNIT
install -d "/etc/systemd/system/msb-seat@\${SEAT}.service.d"
cat > "/etc/systemd/system/msb-seat@\${SEAT}.service.d/limits.conf" <<EOF
[Service]
MemoryMax=${memory}M
EOF
printf 'disk_gb=%s\\nmemory_mb=%s\\n' '${disk}' '${memory}' > "/etc/msb/seats/$SEAT"
chmod 644 "/etc/msb/seats/$SEAT"
systemctl daemon-reload
echo MSB_SEAT_READY
`;
}
