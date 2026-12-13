function shSingle(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`;
}

export function buildAccessScript({ publicKey, username }) {
  const key = shSingle(String(publicKey || '').trim());
  const user = username || 'root';
  const sudo = user === 'root'
    ? ''
    : `
if [ "$(id -u)" -ne 0 ]; then
  echo "$(id -un) ALL=(root) NOPASSWD:ALL" | sudo tee /etc/sudoers.d/msb-install-once >/dev/null
  sudo chmod 440 /etc/sudoers.d/msb-install-once
  sudo visudo -cf /etc/sudoers.d/msb-install-once
fi
`;
  return `bash <<'EOF'
set -euo pipefail
KEY=${key}
umask 077
mkdir -p "$HOME/.ssh"
touch "$HOME/.ssh/authorized_keys"
grep -qxF "$KEY" "$HOME/.ssh/authorized_keys" || echo "$KEY" >> "$HOME/.ssh/authorized_keys"
chmod 700 "$HOME/.ssh"
chmod 600 "$HOME/.ssh/authorized_keys"
${sudo}EOF`;
}

// Независимые сервисы внешнего IP. За NAT hostname -I даёт внутренний адрес,
// поэтому сначала спрашиваем внешний IP, локальный — только крайний запасной путь.
export const EXTERNAL_IP_SERVICES = Object.freeze([
  'https://api.ipify.org',
  'https://ifconfig.me/ip',
  'https://icanhazip.com',
  'https://ident.me',
  'https://checkip.amazonaws.com',
]);

export function buildExternalIpShell(services = EXTERNAL_IP_SERVICES) {
  const list = services.map((item) => shSingle(item)).join(' ');
  return `ip=''
for svc in ${list}; do
  got=$(curl -4 -fsS --max-time 5 "$svc" 2>/dev/null | tr -d '[:space:]' || true)
  if printf '%s' "$got" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}$'; then
    ok=1
    for part in $(printf '%s' "$got" | tr '.' ' '); do [ "$part" -le 255 ] || ok=0; done
    if [ "$ok" = 1 ]; then ip="$got"; break; fi
  fi
done
if [ -z "$ip" ]; then
  ip=$(hostname -I 2>/dev/null | awk '{print $1}')
fi
`;
}

// Команда для клиента: тот же ключ, затем сообщение IP этого заказа.
// Привязка — случайный token заказа, не токен бота и не ключ хостинга.
export function buildHostBindScript({ publicKey, username, announceUrl, bindToken }) {
  const installed = buildAccessScript({ publicKey, username });
  const token = String(bindToken || '').replace(/[^A-Za-z0-9_-]/g, '');
  const url = shSingle(String(announceUrl || ''));
  if (!token || !announceUrl) return installed;
  return `${installed}
${buildExternalIpShell()}[ -n "$ip" ] || exit 1
curl -fsS -X POST ${url} -H 'content-type: application/json' --data-binary @- <<JSON
{"token":"${token}","host":"$ip","ssh_user":"$(id -un)"}
JSON
`;
}
