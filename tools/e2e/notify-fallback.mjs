// Запасное сообщение владельцу для after-deploy.sh: бот TG_TEST_BOT из .env репозитория → первый INSTALLER_ADMIN_TG_IDS Портала,
// отправка с сервера деплоя по ssh. Токен и текст идут через stdin, в вывод не попадают. Текст — NOTIFY_TEXT.
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readEnvFile, createRemote, redactor } from './client-journey.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
const host = process.env.DEPLOY_HOST || 'mp-mv-deploy';
const env = readEnvFile(path.join(REPO, '.env'));
const redact = redactor([env.TG_TEST_BOT, env.NETANGELS_API_KEY]);
try {
  if (!env.TG_TEST_BOT) throw new Error('нет TG_TEST_BOT в .env');
  const chat = createRemote(host, redact).adminTgId();
  const body = Buffer.from(JSON.stringify({ chat_id: chat, text: String(process.env.NOTIFY_TEXT || '') })).toString('base64');
  const q = (s) => "'" + String(s).replace(/'/g, '') + "'";
  const input = 'set -eu\nK=' + q(env.TG_TEST_BOT) + '\nprintf %s ' + q(body)
    + ' | base64 -d | curl -s -m 30 -X POST -H "content-type: application/json" --data-binary @- "https://api.telegram.org/bot$K/sendMessage"\n';
  const out = execFileSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=20', host, 'bash -s'], { input, encoding: 'utf8', timeout: 60000 });
  let r = {};
  try { r = JSON.parse(out || '{}'); } catch { r = {}; }
  if (!r.ok) throw new Error('sendMessage: ' + (r.description || 'нет ответа'));
  console.log('запасной путь: доставлено (message_id ' + r.result?.message_id + ')');
} catch (err) {
  console.log('запасной путь: НЕ доставлено — ' + redact(err.message).slice(0, 200));
  process.exit(1);
}
