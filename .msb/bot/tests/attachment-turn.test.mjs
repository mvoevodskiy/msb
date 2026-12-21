import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { runAgentTurn } from '../src/agent/turn.mjs';
import { loadState, saveState } from '../src/state.mjs';
import { fixture } from './helpers/menu-fixture.mjs';
import { mcpFixture } from './helpers/mcp-fixture.mjs';
import { nativeFixtures } from './helpers/mcp-launch-fixture.mjs';

async function until(check, label = 'condition') {
  const end = performance.now() + 5000;
  while (!check()) {
    if (performance.now() > end) throw Error(`Timed out waiting for ${label}`);
    await new Promise(r => setTimeout(r, 10));
  }
}

function albumPhoto(f, id, extra = {}) {
  return f.bot.handleUpdate({ message: {
    message_id: id, date: 1, chat: { id: 42 },
    from: { id: 42, is_bot: false, first_name: 'Owner' },
    media_group_id: 'fixture-album', photo: [{ file_id: `photo-${id}`, file_size: 4 }], ...extra,
  } });
}

test('photo attachment reaches the agent turn with a saved .media path', async (t) => {
  const prompts = [];
  const f = await fixture(t, async ({ prompt }) => {
    prompts.push(prompt);
    return { ok: true, text: 'Вижу фото.' };
  }, { overlay: false });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    arrayBuffer: async () => Uint8Array.from([9, 8, 7, 6]).buffer,
  });
  t.after(() => { globalThis.fetch = originalFetch; });

  await f.bot.handleUpdate({
    message: {
      message_id: 50, date: 1, chat: { id: 42 },
      from: { id: 42, is_bot: false, first_name: 'Owner' },
      photo: [{ file_id: 'p1', file_size: 4 }],
      caption: 'Опиши',
    },
  });
  await until(() => prompts.length === 1, 'photo prompt');
  assert.match(prompts[0], /Опиши/);
  assert.match(prompts[0], /\.media\//);
  await until(() => f.messages.some(m => /Вижу фото/.test(m)) || f.edits.some(m => /Вижу фото/.test(m)), 'photo answer');
});

test('/stop cancels an album still collecting and updates its status', async t => {
  let calls = 0;
  const f = await fixture(t, async () => { calls++; }, { overlay: false });
  await albumPhoto(f, 60);
  assert.match(f.messages.at(-1), /Получаю медиа/);
  await f.message('/stop');
  assert.equal(f.messages.at(-1), 'Моя остановочка ✋🏽⛔️');
  await until(() => f.edits.includes('Моя остановочка ✋🏽⛔️'), 'album status after stop');
  assert.equal(calls, 0);
});

for (const provider of ['codex','cursor','grok','qwen','openai','claude']) test(provider+' receives one forwarded voice/document batch with its reply in arrival order', async t => {
  const turns = [], downloads = [];
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, async turn => {
    turns.push(turn);
    if (turns.length === 1) await held;
    return { ok: true, text: 'Готово.' };
  }, { overlay: false });
  if (provider !== 'codex') await saveState({engine:'cc',extAuthBypass:provider === 'claude' ? undefined : provider,
    authMode:'subscription',hasSubscriptionAuth:true});
  process.env.DEEPGRAM_API_KEY = 'test-stt';
  delete process.env.STT_COMMAND;
  t.mock.method(f.bot.api, 'getFile', async fileId => {
    downloads.push(fileId);
    return { file_path: fileId };
  });
  const document = 'Код документа: DOC-QUEUE-428';
  t.mock.method(globalThis, 'fetch', async url => {
    if (String(url).startsWith('https://api.deepgram.com/')) {
      return { ok: true, json: async () => ({ results: { channels: [{ alternatives: [{ transcript: 'Фиолетовый компас 428' }] }] } }) };
    }
    const body = String(url).endsWith('/voice.ogg') ? 'OggS' : document;
    return { ok: true, arrayBuffer: async () => new TextEncoder().encode(body).buffer };
  });
  const source = { type: 'hidden_user', sender_user_name: 'Test' };
  const send = (id, message) => f.bot.handleUpdate({ message: {
    message_id: id, date: 1, chat: { id: 42 }, from: { id: 42 }, ...message,
  } });
  try {
    await f.message('предыдущий ход');
    await until(() => turns.length === 1, 'active turn');
    await send(71, { voice: { file_id: 'voice.ogg', duration: 4 }, forward_origin: source });
    await send(72, {
      document: { file_id: 'doc.txt', file_name: 'doc.txt', mime_type: 'text/plain', file_size: 55 },
      caption: 'Подпись документа', forward_origin: source,
    });
    await send(73, {
      text: 'Проверь пачку', reply_to_message: { from: { id: 42 }, text: 'Полное сообщение' },
      quote: { text: 'Контрольная цитата' },
    });
    assert.deepEqual(downloads, [], 'queued batch must not start in parallel');
  } finally { release(); }
  await until(() => turns.length === 2, 'forwarded batch reaches Codex');
  const { prompt, requireCodex } = turns[1];
  assert.match(prompt, /пачку из 3 сообщений/);
  assert.match(prompt, /#1 [^\n]*голосовое[\s\S]*Фиолетовый компас 428[\s\S]*#2 [^\n]*файл doc\.txt[^\n]*\/\.media\/[\s\S]*Подпись документа[\s\S]*Код документа: DOC-QUEUE-428[\s\S]*#3 [^\n]*комментарий пользователя[\s\S]*Контрольная цитата[\s\S]*Проверь пачку/);
  assert.doesNotMatch(prompt, /Полное сообщение/);
  assert.deepEqual(downloads, ['voice.ogg', 'doc.txt']);
  assert.equal(Boolean(requireCodex), provider === 'codex');
  assert.equal(turns[1].attachmentProvider,provider);
  assert.ok([...f.messages, ...f.edits].some(text => text.includes('загружаю медиа (2)')));
});

test('a forwarded voice note delivered as an ogg file is transcribed', async t => {
  const prompts = [];
  const downloads = [];
  const f = await fixture(t, async ({ prompt }) => {
    prompts.push(prompt);
    return { ok: true, text: 'Слышу.' };
  }, { overlay: false });
  process.env.DEEPGRAM_API_KEY = 'test-stt';
  delete process.env.STT_COMMAND;
  t.mock.method(f.bot.api, 'getFile', async fileId => {
    downloads.push(fileId);
    return { file_path: fileId, file_size: 4 };
  });
  t.mock.method(globalThis, 'fetch', async url => {
    if (String(url).startsWith('https://api.deepgram.com/')) {
      return { ok: true, json: async () => ({ results: { channels: [{ alternatives: [{ transcript: 'Пересланный голос файлом' }] }] } }) };
    }
    return { ok: true, arrayBuffer: async () => new TextEncoder().encode('OggS').buffer };
  });
  await f.bot.handleUpdate({ message: {
    message_id: 81, date: 1, chat: { id: 42 }, from: { id: 42 },
    document: { file_id: 'forwarded-voice.ogg', file_name: 'voice.ogg', mime_type: 'audio/ogg', file_size: 4 },
    caption: 'Это голос',
    forward_origin: { type: 'hidden_user', sender_user_name: 'Test' },
  } });
  await until(() => prompts.length === 1, 'forwarded voice file');
  assert.deepEqual(downloads, ['forwarded-voice.ogg']);
  assert.match(prompts[0], /голосовое/);
  assert.match(prompts[0], /Пересланный голос файлом/);
  assert.match(prompts[0], /Это голос/);
  assert.doesNotMatch(prompts[0], /Открой и проанализируй/);
});

test('an ogg file that was not forwarded stays a document', async t => {
  const prompts = [];
  const f = await fixture(t, async ({ prompt }) => {
    prompts.push(prompt);
    return { ok: true, text: 'Файл на месте.' };
  }, { overlay: false });
  let deepgram = 0;
  t.mock.method(f.bot.api, 'getFile', async fileId => ({ file_path: fileId, file_size: 4 }));
  t.mock.method(globalThis, 'fetch', async url => {
    if (String(url).startsWith('https://api.deepgram.com/')) deepgram += 1;
    return { ok: true, arrayBuffer: async () => new TextEncoder().encode('OggS').buffer };
  });
  await f.bot.handleUpdate({ message: {
    message_id: 82, date: 1, chat: { id: 42 }, from: { id: 42 },
    document: { file_id: 'local-voice.ogg', file_name: 'voice.ogg', mime_type: 'audio/ogg', file_size: 4 },
  } });
  await until(() => prompts.length === 1, 'plain ogg document');
  assert.equal(deepgram, 0);
  assert.match(prompts[0], /voice\.ogg/);
  assert.match(prompts[0], /\.media\//);
  assert.doesNotMatch(prompts[0], /Расшифровка голосового/);
});

test('the album preserves the quoted reply when a later photo has no reply', async t => {
  const prompts = [];
  const f = await fixture(t, async ({ prompt }) => {
    prompts.push(prompt);
    return { ok: true, text: 'Альбом получен.' };
  }, { overlay: false });
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: true, arrayBuffer: async () => Uint8Array.from([1, 2, 3, 4]).buffer,
  }));

  await albumPhoto(f, 61, {
    reply_to_message: { from: { id: 99 }, text: 'Исходное сообщение' },
    quote: { text: 'Выбранная цитата альбома' },
  });
  await albumPhoto(f, 62, { caption: 'Сравни эти фотографии' });
  await until(() => prompts.length === 1, 'album prompt');
  assert.match(prompts[0], /Выбранная цитата альбома/);
  assert.match(prompts[0], /Фото 2:/);
  assert.match(prompts[0], /Сравни эти фотографии/);
});

test('two album photos saved in the same millisecond retain their own bytes', async t => {
  const prompts = [];
  const f = await fixture(t, async ({ prompt }) => {
    prompts.push(prompt);
    return { ok: true, text: 'Альбом получен.' };
  }, { overlay: false });
  t.mock.method(f.bot.api, 'getFile', async fileId => ({ file_path: fileId }));
  const images = { 'photo-64': [1, 2, 3], 'photo-65': [4, 5, 6] };
  t.mock.method(globalThis, 'fetch', async url => ({
    ok: true,
    arrayBuffer: async () => Uint8Array.from(images[new URL(url).pathname.split('/').at(-1)]).buffer,
  }));
  const instant = Date.now();
  t.mock.method(Date, 'now', () => instant);

  await albumPhoto(f, 64);
  await albumPhoto(f, 65);
  await until(() => prompts.length === 1, 'album prompt');

  const files = [...prompts[0].matchAll(/^Фото \d+: (.+)$/gm)].map(match => match[1]);
  assert.equal(files[0], path.join(f.workspace, '.media', `${instant}_album_photo.jpg`));
  assert.deepEqual(await Promise.all(files.map(file => fs.readFile(file))), Object.values(images).map(bytes => Buffer.from(bytes)));
  assert.equal(new Set(files).size, 2);
  assert.equal(prompts[0], `Пользователь отправил 2 фото. Файлы уже сохранены — открой через Read:\nФото 1: ${files[0]}\nФото 2: ${files[1]}\n\nГалерея из 2 изображений. Проанализируй.`);
});

test('model voice markers are stripped from text and sent as sendVoice', async (t) => {
  const f = await fixture(t, async () => ({
    ok: true,
    text: [
      'Озвучу урок.',
      `[ГОЛОС: ${path.join('runs', 'part.ogg')} Урок 1]`,
      'Готово.',
    ].join('\n'),
  }), { overlay: false });
  await fs.mkdir(path.join(f.workspace, 'runs'), { recursive: true });
  await fs.writeFile(path.join(f.workspace, 'runs', 'part.ogg'), Buffer.from('OggS'));

  await f.message('сделай голос');
  await until(() => f.mediaSends.some(call => call.method === 'sendVoice'), 'voice send');
  const delivered = [...f.messages, ...f.edits].join('\n');
  assert.doesNotMatch(delivered, /\[ГОЛОС:/);
  assert.match(delivered, /Озвучу урок|Готово/);
  assert.equal(f.mediaSends[0].options.caption, 'Урок 1');
});

test('Codex attachment turn sends a relative file from the captured project', async t => {
  const f = await mcpFixture(t, 'codex', { runTurn: runAgentTurn });
  const native = await nativeFixtures(f);
  const project = path.join(f.home, 'projects', 'media-fixture');
  await fs.mkdir(project, { recursive: true });
  await fs.writeFile(path.join(project, 'project-only.txt'), 'fixture project result');
  await saveState({ ...(await loadState()).state, activeProject: 'media-fixture' });
  await native.respond('Вложение обработано.\n[ФАЙЛ: project-only.txt]');
  const incoming = Buffer.from('attachment contents fixture');
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: true, arrayBuffer: async () => Uint8Array.from(incoming).buffer,
  }));

  await f.bot.handleUpdate({ message: {
    message_id: 63, date: 1, chat: { id: 42 },
    from: { id: 42, is_bot: false, first_name: 'Owner' },
    document: { file_id: 'doc', file_name: 'note.txt', file_size: incoming.length, mime_type: 'text/plain' },
  } });
  await until(() => f.messages.some(text => text.includes('Вложение обработано')), 'Codex attachment answer');
  await f.bot.stop();
  const call = (await native.trace()).find(row => row.kind === 'codex-app-turn');
  assert.equal(call.argv.at(-1), 'app-server');
  assert.equal(call.cwd, await fs.realpath(project));
  assert.match(call.prompt, /attachment contents fixture/);
  assert.equal(f.mediaSends.length, 1);
  assert.equal(f.mediaSends[0].method, 'sendDocument');
  assert.equal(f.mediaSends[0].media.filename, 'project-only.txt');
});

test('a queued attachment cannot cross a provider switch or claim a new session', async t => {
  await fixture(t, undefined, {overlay:false});
  await saveState({engine:'cc',extAuthBypass:'grok'});
  const before = (await loadState()).state;
  const result = await runAgentTurn({prompt:'private attachment',attachmentProvider:'qwen'});
  assert.equal(result.error,'provider_changed');
  assert.deepEqual((await loadState()).state,before);
});
