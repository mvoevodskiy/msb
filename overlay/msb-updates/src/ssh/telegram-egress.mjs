function shSingle(value) {
  return `'${String(value ?? '').replaceAll("'", `'\\''`)}'`;
}

export function buildTelegramEgressScript(egress = {}) {
  const endpoint = shSingle(egress.endpoint || '');
  const publicKey = shSingle(egress.publicKey || '');
  const address = shSingle(egress.address || '');
  const privateKey = shSingle(egress.privateKey || '');
  const allowed = shSingle(egress.allowedIps || '');
  const forward = shSingle(egress.forward || '');
  return `#!/bin/bash
set -euo pipefail
if curl -fsS -o /dev/null --max-time 12 https://api.telegram.org/; then
  echo MSB_TG_OK
  exit 0
fi
ENDPOINT=${endpoint}
PUB=${publicKey}
ADDR=${address}
PRIV=${privateKey}
ALLOWED=${allowed}
FORWARD=${forward}
if [ -n "$FORWARD" ]; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq iptables
  install -d /usr/local/sbin
  cat > /usr/local/sbin/msb-tg-egress.sh <<EOF
#!/bin/bash
set -euo pipefail
FORWARD=$FORWARD
for net in 149.154.160.0/20 91.108.4.0/22 91.108.8.0/22 91.108.12.0/22 91.108.16.0/22 91.108.56.0/22; do
  iptables -t nat -C OUTPUT -p tcp -d "\\$net" --dport 443 -j DNAT --to-destination "\\$FORWARD" 2>/dev/null \\
    || iptables -t nat -A OUTPUT -p tcp -d "\\$net" --dport 443 -j DNAT --to-destination "\\$FORWARD"
done
EOF
  chmod 755 /usr/local/sbin/msb-tg-egress.sh
  cat > /etc/systemd/system/msb-tg-egress.service <<'UNIT'
[Unit]
Description=MSB Telegram egress
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/msb-tg-egress.sh
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
UNIT
  systemctl enable msb-tg-egress
  /usr/local/sbin/msb-tg-egress.sh
  if curl -fsS -o /dev/null --max-time 20 https://api.telegram.org/; then
    echo MSB_TG_OK
    exit 0
  fi
fi
if [ -z "$PRIV" ] || [ -z "$ENDPOINT" ] || [ -z "$PUB" ] || [ -z "$ADDR" ] || [ -z "$ALLOWED" ]; then
  echo MSB_TG_BLOCKED
  exit 0
fi
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq wireguard-tools
install -d -m 700 /etc/wireguard
umask 077
cat > /etc/wireguard/msb-tg.conf <<EOF
[Interface]
PrivateKey = $PRIV
Address = $ADDR

[Peer]
PublicKey = $PUB
Endpoint = $ENDPOINT
AllowedIPs = $ALLOWED
PersistentKeepalive = 25
EOF
chmod 600 /etc/wireguard/msb-tg.conf
wg-quick down msb-tg >/dev/null 2>&1 || true
wg-quick up msb-tg
systemctl enable wg-quick@msb-tg >/dev/null 2>&1 || true
if curl -fsS -o /dev/null --max-time 20 https://api.telegram.org/; then
  echo MSB_TG_OK
else
  echo MSB_TG_BLOCKED
fi
`;
}
