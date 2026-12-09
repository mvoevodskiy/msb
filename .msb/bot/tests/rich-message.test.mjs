import test from 'node:test';
import assert from 'node:assert/strict';
import { deliverTurnResponse } from '../src/telegram/response.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { appendRichFooter, liftInlinePhotos, prepareRichHtml } from '../src/telegram/rich-message.mjs';
import { deliverSavedPrompt } from '../src/autonomy/prompt-delivery.mjs';
import { buildSystemPrompt } from '../src/agent/system-prompt.mjs';

function fixture({ richError } = {}) {
  const calls = [];
  const ctx = {
    chat: { id: 42 },
    message: { message_id: 501, message_thread_id: 7 },
    api: {
      async deleteMessage(chatId, messageId) {
        calls.push({ method: 'delete', chatId, messageId });
      },
    },
    async reply(text, options) {
      calls.push({ method: 'send', text, options });
    },
    async replyWithRichMessage(rich, options) {
      calls.push({ method: 'rich', rich, options });
      if (richError) throw richError;
    },
  };
  return { ctx, calls };
}

const table = '<table><tr><th>Имя</th></tr><tr><td>RAID</td></tr></table>';

test('classic markup is not a rich candidate', () => {
  assert.equal(prepareRichHtml('<b>жирный</b> <code>код</code>'), null);
  assert.equal(prepareRichHtml('<blockquote>цитата</blockquote> <a href="https://example.test">ссылка</a>'), null);
  assert.equal(prepareRichHtml('Это слово table, без тега'), null);
  assert.equal(prepareRichHtml('```js\nconst html = "<table><tr><td>x</td></tr></table>";\n```'), null);
  assert.equal(prepareRichHtml('<pre><code><table><tr><td>x</td></tr></table></code></pre>'), null);
});

test('table, heading and list become rich HTML; a code fence does not', () => {
  const htmlTable = prepareRichHtml(table);
  assert.match(htmlTable.html, /<table>/);
  assert.match(htmlTable.html, /<th>Имя<\/th>/);
  assert.match(htmlTable.html, /<td>RAID<\/td>/);

  const structured = prepareRichHtml('<h3>Статус</h3><ul><li>пункт</li></ul>');
  assert.match(structured.html, /<h3>Статус<\/h3>/);
  assert.match(structured.html, /<ul><li>пункт<\/li><\/ul>/);

  const fenced = prepareRichHtml('```html\n<table><tr><td>RAID</td></tr></table>\n```');
  assert.match(fenced.html, /<table>/);
  assert.match(fenced.html, /<td>RAID<\/td>/);
  assert.doesNotMatch(fenced.html, /<pre>/);
});

test('GFM table becomes a rich table and unknown markup stays visible text', () => {
  const gfm = prepareRichHtml('| Имя | Статус |\n| --- | --- |\n| RAID | ок |');
  assert.match(gfm.html, /<th>Имя<\/th><th>Статус<\/th>/);
  assert.match(gfm.html, /<td>RAID<\/td><td>ок<\/td>/);

  const dirty = prepareRichHtml('<h3>A</h3><div class="x">текст</div><script>alert(1)</script>');
  assert.match(dirty.html, /<h3>A<\/h3>/);
  assert.match(dirty.html, /&lt;div class="x"&gt;текст&lt;\/div&gt;/);
  assert.doesNotMatch(dirty.html, /<div|<script|alert/);

  const link = prepareRichHtml(`${table}<a href="javascript:bad()">текст</a>`);
  assert.doesNotMatch(link.html, /<a\b/);
  assert.match(link.html, /текст/);
});

test('a table wider than 20 columns falls back instead of being sent as rich', () => {
  const wide = `<table><tr>${'<td>a</td>'.repeat(21)}</tr></table>`;
  assert.deepEqual(prepareRichHtml(wide), { fallback: 'columns' });
});

test('footer is a paragraph after the table', () => {
  assert.equal(
    appendRichFooter('<table><tr><td>a</td></tr></table>', '\n\n<blockquote>⏱ 1.0s</blockquote>'),
    '<table><tr><td>a</td></tr></table>\n<p>⏱ 1.0s</p>',
  );
});

test('deliverTurnResponse keeps a short classic answer on sendMessage', async () => {
  const { ctx, calls } = fixture();
  const result = await deliverTurnResponse(ctx, 101, '<b>Готово</b>', { elapsedMs: 1000 });
  assert.deepEqual(result, { method: 'send', messages: 1 });
  assert.deepEqual(calls.map((call) => call.method), ['delete', 'send']);
  assert.equal(calls[1].options.parse_mode, 'HTML');
  assert.equal(calls[1].text, '<b>Готово</b>\n\n<blockquote>⏱ 1.0s</blockquote>');
});

test('a table is one rich message in the same thread, with the footer outside the table', async () => {
  const { ctx, calls } = fixture();
  const result = await deliverTurnResponse(ctx, 101, `<h3>Статус</h3>${table}`, { elapsedMs: 1000 });
  assert.deepEqual(result, { method: 'rich', messages: 1 });
  assert.deepEqual(calls.map((call) => call.method), ['delete', 'rich']);
  assert.match(calls[1].rich.html, /<h3>Статус<\/h3>/);
  assert.match(calls[1].rich.html, /<td>RAID<\/td>/);
  assert.match(calls[1].rich.html, /<\/table>\n<p>⏱ 1\.0s<\/p>$/);
  assert.equal(calls[1].options.message_thread_id, 7);
  assert.deepEqual(calls[1].options.link_preview_options, { is_disabled: true });
  assert.equal(calls[1].options.parse_mode, undefined);
});

test('rich API failure falls back to a readable classic message', async () => {
  const { ctx, calls } = fixture({ richError: new Error("Bad Request: can't parse entities") });
  const result = await deliverTurnResponse(ctx, null, table, { elapsedMs: 1000 });
  assert.equal(result.method, 'send');
  const sent = calls.find((call) => call.method === 'send');
  assert.match(sent.text, /RAID/);
  assert.equal(sent.options.parse_mode, 'HTML');
});

test('a long rich paragraph is not cut at the classic 4000 limit', async () => {
  const { ctx, calls } = fixture();
  const text = `<p>${'я'.repeat(5000)}</p>`;
  const result = await deliverTurnResponse(ctx, null, text);
  assert.deepEqual(result, { method: 'rich', messages: 1 });
  assert.ok(calls[0].rich.html.length > 4000);
});

test('saved-prompt digest uses rich for a table and classic HTML for a short report', async () => {
  const sent = [];
  const api = {
    async sendMessage(_chat, text) { sent.push({ method: 'send', text }); },
    async sendRichMessage(_chat, rich) { sent.push({ method: 'rich', html: rich.html }); },
  };
  const signal = AbortSignal.timeout(5_000);
  await deliverSavedPrompt(api, 1, { status: 'ok', quietOwner: true, text: table }, signal);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].method, 'rich');
  assert.match(sent[0].html, /<td>RAID<\/td>/);

  sent.length = 0;
  await deliverSavedPrompt(api, 1, { status: 'ok', quietOwner: true, text: '<b>Коротко</b>' }, signal);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].method, 'send');
  assert.match(sent[0].text, /<b>Коротко<\/b>/);
});

test('photo markers stay in place, in order, up to the limit of 50', () => {
  const lifted = liftInlinePhotos('до [ФОТО: a.png] середина [PHOTO: b.png a < b] после');
  assert.deepEqual(lifted.photos.map((photo) => photo.path), ['a.png', 'b.png']);
  assert.equal(lifted.overflow, 0);
  assert.equal(
    lifted.text,
    'до <img src="tg://photo?id=p0"> середина <figure><img src="tg://photo?id=p1"><figcaption>a &lt; b</figcaption></figure> после',
  );
  const many = liftInlinePhotos(Array.from({ length: 51 }, (_, index) => `[ФОТО: p${index}.png]`).join('\n'));
  assert.equal(many.photos.length, 50);
  assert.equal(many.overflow, 1);
  assert.match(many.text, /<img src="tg:\/\/photo\?id=p0">/);
  assert.match(many.text, /<img src="tg:\/\/photo\?id=p49">/);
  assert.match(many.text, /\[ФОТО: p50\.png\]/);
  assert.equal(many.text.match(/<img /g).length, 50);
});

test('several photos are attached inside one rich message in marker order', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'msb-rich-photo-'));
  try {
    await fs.writeFile(path.join(dir, 'a.png'), 'one');
    await fs.writeFile(path.join(dir, 'b.png'), 'two');
    const lifted = liftInlinePhotos('Схема [ФОТО: a.png] и ещё [ФОТО: b.png вид] в конце.');
    const { ctx, calls } = fixture();
    const result = await deliverTurnResponse(ctx, 101, lifted.text, { elapsedMs: 1000 }, { photos: lifted.photos, cwd: dir });
    assert.equal(result.photosInMessage, true);
    assert.deepEqual(result.failedPhotos, []);
    const rich = calls.find((call) => call.method === 'rich');
    assert.match(rich.rich.html, /Схема <img src="tg:\/\/photo\?id=p0"> и ещё/);
    assert.match(rich.rich.html, /<figcaption>вид<\/figcaption>/);
    assert.match(rich.rich.html, /в конце\./);
    assert.deepEqual(rich.rich.media.map((item) => item.id), ['p0', 'p1']);
    assert.deepEqual(rich.rich.media.map((item) => item.media.media.filename), ['a.png', 'b.png']);
    assert.equal(calls.some((call) => call.method === 'send'), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a missing photo is left out of the message and reported for a separate send', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'msb-rich-photo-'));
  try {
    await fs.writeFile(path.join(dir, 'a.png'), 'one');
    const lifted = liftInlinePhotos('есть [ФОТО: a.png] нет [ФОТО: missing.png]');
    const { ctx, calls } = fixture();
    const result = await deliverTurnResponse(ctx, null, lifted.text, {}, { photos: lifted.photos, cwd: dir });
    assert.equal(result.photosInMessage, true);
    assert.equal(result.failedPhotos[0].path, 'missing.png');
    const rich = calls.find((call) => call.method === 'rich');
    assert.match(rich.rich.html, /id=p0/);
    assert.doesNotMatch(rich.rich.html, /id=p1|missing\.png/);
    assert.deepEqual(rich.rich.media.map((item) => item.id), ['p0']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('runtime prompt asks for rich structure as the ordinary answer shape', async () => {
  const prompt = await buildSystemPrompt({ workspace: '/tmp/msb-rich-missing-workspace', cwd: '/tmp' });
  assert.match(prompt, /отдельной настройки нет/);
  assert.match(prompt, /<table><tr><th><\/th><\/tr><tr><td><\/td><\/tr>/);
  assert.match(prompt, /Короткая реплика/);
});
