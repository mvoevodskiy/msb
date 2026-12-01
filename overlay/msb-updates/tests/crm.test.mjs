import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDirectorySync } from '../src/portal/directory.mjs';

const PLATFORM = 'hcloud_test_token_value_123456';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('portal copy keeps the server and drops the platform token', async () => {
  const calls = [];
  const portal = {
    enabled: true,
    async withTransaction(fn) {
      await fn(async (text) => {
        calls.push(text);
        if (text.startsWith('SELECT id FROM clients')) return { rows: [{ id: 'c1' }] };
        return { rows: [] };
      });
    },
  };
  await createDirectorySync(portal).save('installation', {
    id: 'srv_1',
    owner_tg_user_id: 7,
    owner_name: 'Иван',
    origin: 'setup',
    host: '203.0.113.10',
    status: 'ready',
    platform_token: PLATFORM,
  });
  const blob = calls.join('\n');
  assert.match(blob, /INSERT INTO installations/);
  assert.doesNotMatch(blob, new RegExp(PLATFORM));
});

test('installer bot gains no crm button', () => {
  const text = fs.readFileSync(path.join(root, 'src/bot/app.mjs'), 'utf8');
  assert.doesNotMatch(text, /\/crm|CRM/);
  assert.match(text, /inst:status:/);
  assert.match(text, /inst:reinstall:/);
  assert.match(text, /Снять ключ/);
  assert.match(text, /Установить бота/);
  assert.match(text, /Переустановить бота/);
  assert.match(text, /С данными/);
  assert.match(text, /Сменить токен/);
  assert.match(text, /Сменить ID/);
  assert.match(text, /себе/);
});
