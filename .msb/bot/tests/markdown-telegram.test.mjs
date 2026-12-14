import test from 'node:test';
import assert from 'node:assert/strict';
import { renderResponseHtml, splitHtml, deliverTurnResponse } from '../src/telegram/response.mjs';
import { prepareRichHtml } from '../src/telegram/rich-message.mjs';

// Real Composer answer (14.12, bot default): Markdown, not Telegram HTML.
const SAMPLE = [
  '### Что внедрено', '',
  '**Каталог** — ленты «Нужно действие / Редакция / Из Сита / Архив» с фильтрацией через BunitMatchesCatalogFeedB.', '',
  '**Участники** — BDELETE /v1/projects/:id/members/:userIdB (только owner); кнопка «Убрать».', '',
  '### Проверки', '',
  '[x] Bapps/editorB: build ✓, 179 тестов ✓',
  '[x] Bapps/apiB: projects API ✓', '',
  '### Не в этой итерации (как в макетах v2)', '',
  'Полная перекомпоновка UnitPage.', '',
  'Изменения: 14 files changed, 1215 insertions(+), 217 deletions(-).',
].join('\n').replaceAll('B', '\x60');

function balanced(html) {
  const stack = [];
  for (const [, close, name] of html.matchAll(/<(\/)?([a-z][\w-]*)[^>]*>/gi)) {
    if (['br', 'hr', 'img'].includes(name)) continue;
    if (close) assert.equal(stack.pop(), name, html); else stack.push(name);
  }
  assert.deepEqual(stack, [], html);
}

test('owner sample: rich message has headings, a task list and no raw Markdown', () => {
  const { html } = prepareRichHtml(SAMPLE);
  assert.match(html, /<h3>Что внедрено<\/h3>/);
  assert.match(html, /<h3>Не в этой итерации \(как в макетах v2\)<\/h3>/);
  assert.match(html, /<ul><li>✅ <code>apps\/editor<\/code>: build ✓, 179 тестов ✓<\/li><li>✅ <code>apps\/api<\/code>/);
  assert.match(html, /<b>Каталог<\/b>/);
  assert.doesNotMatch(html, /###|\[x\]|\*\*/);
  balanced(html);
});

test('owner sample: classic HTML renders headings bold and tasks as ✅', () => {
  const html = renderResponseHtml(SAMPLE);
  assert.match(html, /^<b>Что внедрено<\/b>\n/);
  assert.match(html, /\n✅ <code>apps\/editor<\/code>: build ✓, 179 тестов ✓\n✅ <code>apps\/api<\/code>/);
  assert.doesNotMatch(html, /###|\[x\]|\*\*/);
  balanced(html);
});

test('task lists with or without a dash, checked and unchecked', () => {
  assert.equal(renderResponseHtml('- [x] a\n- [X] b\n- [ ] c\n[ ] d'), '✅ a\n✅ b\n⬜ c\n⬜ d');
  assert.equal(prepareRichHtml('- [x] a\n- [ ] c').html, '<ul><li>✅ a</li><li>⬜ c</li></ul>');
});

test('bullets, nested and numbered lists; em dash and inline [x] stay literal', () => {
  assert.equal(renderResponseHtml('- a\n* b\n+ c\n• d\n  - e'), '• a\n• b\n• c\n• d\n  ◦ e');
  assert.equal(renderResponseHtml('1. один\n2. два\n   - вложенный\n3. три'), '1. один\n2. два\n  ◦ вложенный\n3. три');
  assert.equal(prepareRichHtml('1. один\n2. два\n   - вложенный\n3. три').html,
    '<ol><li>один</li><li>два<ul><li>вложенный</li></ul></li><li>три</li></ol>');
  assert.equal(prepareRichHtml('3. c\n4. d').html, '<ol start="3"><li>c</li><li>d</li></ol>');
  assert.equal(renderResponseHtml('— реплика\nтекст [x] внутри'), '— реплика\nтекст [x] внутри');
});

test('headings of every level, closing hashes, and non-headings', () => {
  assert.equal(renderResponseHtml('# A\n## B ##\n###### C'), '<b>A</b>\n<b>B</b>\n<b>C</b>');
  assert.equal(prepareRichHtml('## B ##').html, '<h2>B</h2>');
  assert.equal(renderResponseHtml('#hashtag и C# и номер #1'), '#hashtag и C# и номер #1');
});

test('tables: rich table, classic aligned monospace', () => {
  const md = '| Имя | Статус |\n|---|:---:|\n| RAID | **ок** |\n| a<b | x |';
  assert.match(prepareRichHtml(md).html, /<table><thead><tr><th>Имя<\/th><th>Статус<\/th><\/tr><\/thead><tbody><tr><td>RAID<\/td><td><b>ок<\/b><\/td><\/tr><tr><td>a&lt;b<\/td>/);
  const classic = renderResponseHtml(md);
  assert.equal(classic, '<pre>Имя  │ Статус\n─────┼───────\nRAID │ <b>ок</b>\na&lt;b  │ x</pre>');
  balanced(classic);
});

test('rules, quotes, strikethrough, links and images', () => {
  assert.equal(renderResponseHtml('a\n\n---\n\nb'), 'a\n\n──────────\n\nb');
  assert.equal(prepareRichHtml('# t\n\n***').html, '<h1>t</h1>\n\n<hr>');
  assert.equal(renderResponseHtml('> цитата **жирная**\n> - пункт'), '<blockquote>цитата <b>жирная</b>\n• пункт</blockquote>');
  assert.match(prepareRichHtml('> q\n> - i').html, /^<blockquote>q\n<ul><li>i<\/li><\/ul><\/blockquote>$/);
  assert.equal(renderResponseHtml('~~old~~ [док](https://e.test/?a=1&b=2)'), '<s>old</s> <a href="https://e.test/?a=1&amp;b=2">док</a>');
  assert.equal(renderResponseHtml('5 > 3 и a < b'), '5 &gt; 3 и a &lt; b');
});

test('fenced code with language keeps Markdown and HTML literal', () => {
  const fence = '\x60\x60\x60python\n# not heading\n- not list\n<b>\n\x60\x60\x60';
  assert.equal(renderResponseHtml(fence), '<pre><code># not heading\n- not list\n&lt;b&gt;</code></pre>');
  const rich = prepareRichHtml('### Код\n\n' + fence).html;
  assert.match(rich, /<pre><code># not heading\n- not list\n&lt;b&gt;<\/code><\/pre>/);
});

test('Telegram HTML answers are unchanged', () => {
  assert.equal(prepareRichHtml('<h3>A</h3><ul><li>b</li></ul>').html, '<h3>A</h3><ul><li>b</li></ul>');
  assert.equal(renderResponseHtml('<b>x</b> <i>y</i>'), '<b>x</b> <i>y</i>');
});

test('long Markdown in classic mode splits into balanced chunks within 4096', () => {
  const md = Array.from({ length: 300 }, (_, i) => '- [x] пункт **' + i + '** с BкодомB & <тегом>'.replaceAll('B', '\x60')).join('\n');
  const chunks = splitHtml(renderResponseHtml(md), 4000);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) { assert.ok(chunk.length <= 4096); balanced(chunk); assert.doesNotMatch(chunk, /&[a-z]*$/); }
  assert.equal(chunks.join('').replace(/<[^>]+>/g, '').split('✅').length - 1, 300);
});

test('Markdown answer goes out as one rich message; on API rejection, classic HTML; on parse rejection, plain text', async () => {
  const calls = [];
  const make = (richError, sendError) => ({
    chat: { id: 1 }, message: { message_id: 2 }, api: { async deleteMessage() {} },
    async replyWithRichMessage(rich) { calls.push(['rich', rich.html]); if (richError) throw richError; },
    async reply(text, options) {
      calls.push(['send', text, options.parse_mode]);
      if (sendError && options.parse_mode) { const e = sendError; sendError = null; throw e; }
    },
  });
  assert.equal((await deliverTurnResponse(make(), null, SAMPLE)).method, 'rich');
  calls.length = 0;
  await deliverTurnResponse(make(new Error('Bad Request')), null, SAMPLE);
  assert.equal(calls[1][0], 'send');
  assert.match(calls[1][1], /^<b>Что внедрено<\/b>/);
  calls.length = 0;
  await deliverTurnResponse(make(new Error('Bad Request'), new Error("can't parse entities")), null, SAMPLE);
  const plain = calls.at(-1);
  assert.equal(plain[2], undefined);
  assert.match(plain[1], /^Что внедрено\n/);
  assert.match(plain[1], /✅ apps\/editor/);
});
