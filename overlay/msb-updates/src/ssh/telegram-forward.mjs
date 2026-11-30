import { spawn } from 'node:child_process';

function ipv4(value) {
  const text = String(value || '');
  if (!/^(?:\d{1,3}\.){3}\d{1,3}$/.test(text)) return '';
  const parts = text.split('.').map((item) => Number(item));
  if (parts.some((item) => !Number.isInteger(item) || item > 255)) return '';
  return text;
}

export function parseForward(value) {
  const match = String(value || '').match(/^([^:]+):(\d+)$/);
  if (!match) return null;
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host: match[1], port };
}

function runRemoteScript(sshHost, script) {
  return new Promise((resolve) => {
    const child = spawn('ssh', [
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=15',
      sshHost,
      'sudo', '-n', 'bash', '-s',
    ], { env: { ...process.env, LANG: 'C' } });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 60000);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, stdout, stderr: String(err.message || err) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, stdout, stderr });
    });
    child.stdin.end(script);
  });
}

export async function allowTelegramForward({ sshHost, clientIp, listenPort }) {
  const ip = ipv4(clientIp);
  const port = Number(listenPort);
  if (!sshHost || !ip || !Number.isInteger(port)) {
    throw new Error('telegram forward is not configured');
  }
  const script = `#!/bin/bash
set -euo pipefail
PORT=${port}
CLIENT=${ip}
install -d /usr/local/sbin
cat > /usr/local/sbin/msb-tg-forward.py <<'PY'
import socket, threading
def pipe(a, b):
    try:
        while True:
            data = a.recv(65536)
            if not data:
                break
            b.sendall(data)
    except Exception:
        pass
    finally:
        for sock in (a, b):
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except Exception:
                pass
def handle(client):
    remote = socket.create_connection(("api.telegram.org", 443), 20)
    threading.Thread(target=pipe, args=(client, remote), daemon=True).start()
    pipe(remote, client)
    client.close()
    remote.close()
server = socket.socket()
server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
server.bind(("0.0.0.0", ${port}))
server.listen(64)
while True:
    client, _addr = server.accept()
    threading.Thread(target=handle, args=(client,), daemon=True).start()
PY
cat > /etc/systemd/system/msb-tg-forward.service <<UNIT
[Unit]
Description=MSB Telegram API forward
After=network-online.target

[Service]
ExecStart=/usr/bin/python3 /usr/local/sbin/msb-tg-forward.py
Restart=always

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable msb-tg-forward
systemctl restart msb-tg-forward
iptables -C INPUT -p tcp -s "$CLIENT" --dport "$PORT" -j ACCEPT 2>/dev/null || iptables -I INPUT -p tcp -s "$CLIENT" --dport "$PORT" -j ACCEPT
iptables -C INPUT -p tcp --dport "$PORT" -j DROP 2>/dev/null || iptables -A INPUT -p tcp --dport "$PORT" -j DROP
echo MSB_TG_FORWARD_OK
`;
  const result = await runRemoteScript(sshHost, script);
  if (!result.ok || !String(result.stdout).includes('MSB_TG_FORWARD_OK')) {
    throw new Error(String(result.stderr || result.stdout || 'telegram forward failed').slice(0, 300));
  }
}

export async function revokeTelegramForward({ sshHost, clientIp, listenPort }) {
  const ip = ipv4(clientIp);
  const port = Number(listenPort);
  if (!sshHost || !ip || !Number.isInteger(port)) return;
  const script = `#!/bin/bash
set -euo pipefail
while iptables -D INPUT -p tcp -s ${ip} --dport ${port} -j ACCEPT 2>/dev/null; do
  true
done
echo MSB_TG_FORWARD_REVOKED
`;
  const result = await runRemoteScript(sshHost, script);
  if (!result.ok || !String(result.stdout).includes('MSB_TG_FORWARD_REVOKED')) {
    throw new Error(String(result.stderr || result.stdout || 'telegram forward revoke failed').slice(0, 300));
  }
}
