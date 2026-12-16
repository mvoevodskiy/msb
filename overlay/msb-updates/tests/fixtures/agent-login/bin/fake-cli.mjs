#!/usr/bin/env node
// Поддельный CLI агента для тестов запуска входа. Режим — FAKE_MODE.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const mode = process.argv[2] || process.env.FAKE_MODE || 'cursor-ok';
const home = process.env.HOME;
const say = (s) => process.stdout.write(s);
const writeCreds = (rel, data) => {
  fs.mkdirSync(path.dirname(path.join(home, rel)), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(home, rel), JSON.stringify(data), { mode: 0o600 });
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (mode === 'env') {
  say(JSON.stringify({ env: Object.keys(process.env).sort(), home, cwd: process.cwd(), tty: process.stdout.isTTY === true }) + '\r\n');
  process.exit(0);
}
if (mode === 'hang') {
  say('waiting forever\r\n');
  setInterval(() => {}, 1000);
} else if (mode === 'codex-ok') {
  say('\x1b[94mhttps://auth.openai.com/codex/device\x1b[0m\r\n2. Enter this one-time code \x1b[90m(expires in 15 minutes)\x1b[0m\r\n   \x1b[94mWXYZ-12345\x1b[0m\r\n');
  await sleep(300);
  writeCreds('.codex/auth.json', { tokens: { access_token: 'fake' } });
  process.exit(0);
} else if (mode === 'no-file') {
  say('Open a browser and navigate to this link: https://cursor.com/loginDeepControl?challenge=abc\r\n');
  process.exit(0);
} else if (mode === 'fail') {
  say('login failed\r\n');
  process.exit(2);
} else if (mode === 'input') {
  say('https://claude.ai/oauth/authorize?code=true\r\nPaste code here: ');
  const rl = readline.createInterface({ input: process.stdin });
  rl.once('line', (line) => {
    if (line.trim() === 'good-code') {
      writeCreds('.claude/.credentials.json', { claudeAiOauth: { accessToken: 'fake' } });
      process.exit(0);
    }
    say('invalid code\r\n');
    process.exit(1);
  });
} else {
  say('\x1b[36mTip\x1b[0m\r\nOpen a browser and navigate to this link: https://cursor.com/loginDeepControl?challenge=abc&uuid=1\r\n');
  await sleep(300);
  writeCreds('.config/cursor/auth.json', { accessToken: 'fake' });
  writeCreds('.cursor/cli-config.json', { authInfo: { email: 'fake@example.test' } });
  process.exit(0);
}
