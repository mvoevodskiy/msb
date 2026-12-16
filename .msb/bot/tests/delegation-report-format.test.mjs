import test from 'node:test';
import assert from 'node:assert/strict';
import { reportToMarkdown, reportToTelegramHtml } from '../src/bots/delegation.mjs';

const REPORT = '<h3>Слияние overlay socpublisher в живой Пульт</h3>\n<p>Готово: коммит <code>49a72cd</code> в <b>main</b>.</p>\n'
  + '<ul><li>тесты: 42 passed</li><li>сборка &amp; деплой — <a href="https://example.com/pr?a=1&amp;b=2">PR</a></li></ul>\n<p>Осталось: проверить <i>push</i>.<br>Конец.</p>';

test('HTML report becomes Markdown text for the sender turn, words kept, no tags', () => {
  const md = reportToMarkdown(REPORT);
  assert.doesNotMatch(md, /<\/?(h3|p|ul|li|b|code|a|i|br)\b/);
  assert.match(md, /\*\*Слияние overlay socpublisher в живой Пульт\*\*/);
  assert.match(md, /`49a72cd`/);
  assert.match(md, /• тесты: 42 passed/);
  assert.match(md, /\[PR\]\(https:\/\/example\.com\/pr\?a=1&b=2\)/);
  assert.match(md, /сборка & деплой/);
  assert.match(md, /проверить _push_\.\nКонец\./);
});

test('Telegram HTML keeps only supported tags and renders formatting', () => {
  const html = reportToTelegramHtml(REPORT);
  assert.doesNotMatch(html, /<\/?(h3|p|ul|li|br|div)\b/);
  assert.doesNotMatch(html, /&lt;(h3|p|b|code|a)\b/);
  assert.match(html, /<b>Слияние overlay socpublisher в живой Пульт<\/b>/);
  assert.match(html, /<code>49a72cd<\/code>/);
  assert.match(html, /<a href="https:\/\/example\.com\/pr\?a=1&amp;b=2">PR<\/a>/);
  assert.match(html, /сборка &amp; деплой/);
});

test('plain and Markdown reports pass unchanged; stray angle brackets stay escaped', () => {
  assert.equal(reportToMarkdown('Сделано: **x**, a < b'), 'Сделано: **x**, a < b');
  const html = reportToTelegramHtml('if a < b && <script>x<\/script>');
  assert.match(html, /&lt;script&gt;/);
});

test('h1–h6 and div are converted', () => {
  const md = reportToMarkdown('<h1>A</h1><div>B</div><h6>C</h6><p>D</p>');
  assert.equal(md, '**A**\nB\n\n**C**\nD');
});

