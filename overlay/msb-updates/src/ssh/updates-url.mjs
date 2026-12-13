function shSingle(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`;
}

export function buildUpdatesUrlScript(baseUrl, adminId, updatesToken, seatUser) {
  const seat = seatUser && seatUser !== 'client' ? String(seatUser) : '';
  if (seat && !/^[a-z][a-z0-9]{0,31}$/.test(seat)) throw new Error('bad seat');
  const user = seat || 'client';
  const url = shSingle(String(baseUrl || '').trim().replace(/\/$/, ''));
  const owner = Number(adminId);
  const admin = Number.isSafeInteger(owner) && owner > 0 ? shSingle(String(owner)) : "''";
  const token = shSingle(String(updatesToken || ''));
  return `#!/bin/bash
set -euo pipefail
URL=${url}
ADMIN=${admin}
TOKEN=${token}
if [ -z "$URL" ]; then
  echo MSB_UPDATES_URL_EMPTY
  exit 1
fi
id ${user} >/dev/null 2>&1 || { echo MSB_UPDATES_URL_NO_CLIENT; exit 1; }
install -d -m 700 -o ${user} -g ${user} /home/${user}/.msb
envf=/home/${user}/.msb/.env
touch "$envf"
python3 - "$URL" "$ADMIN" "$TOKEN" "$envf" <<'PY'
import sys
from pathlib import Path
url, admin, token, path = sys.argv[1], sys.argv[2], sys.argv[3], Path(sys.argv[4])
lines = path.read_text().splitlines() if path.exists() else []
wanted = {"MSB_UPDATES_URL": url}
if admin:
    wanted["ADMIN_ID"] = admin
if token:
    wanted["MSB_UPDATES_TOKEN"] = token
found = set()
out = []
for line in lines:
    key = line.split("=", 1)[0]
    if key in wanted:
        out.append(key + "=" + wanted[key])
        found.add(key)
    else:
        out.append(line)
for key, value in wanted.items():
    if key not in found:
        out.append(key + "=" + value)
path.write_text("\\n".join(out) + "\\n")
PY
chown ${user}:${user} "$envf"
chmod 600 "$envf"
echo MSB_UPDATES_URL_SET
`;
}
