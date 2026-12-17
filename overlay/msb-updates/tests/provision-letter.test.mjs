import test from 'node:test';
import assert from 'node:assert/strict';

test('the setup letter names the tariff, keeps the setup link and gives the support contacts', async () => {
  const { setupLetter, setupLink } = await import('../src/payments/provision.mjs');
  for (const [tariff, name] of [['max', 'Максимальный'], ['full', 'Только бот'], ['start', 'Старт']]) {
    const url = setupLink('aide.win', 'site_0123456789abcdef', tariff);
    const letter = setupLetter(url, tariff);
    assert.equal(letter.subject, 'Настройка Aide — тариф «' + name + '»');
    assert.ok(letter.text.includes('Тариф: ' + name), tariff);
    assert.ok(letter.text.includes('https://aide.win/install?id=site_0123456789abcdef&plan=' + tariff), tariff);
    assert.ok(letter.text.startsWith('Здравствуйте!\n\nОплата прошла'), tariff);
    assert.match(letter.text, /m@aide\.win/);
    assert.match(letter.text, /@aide_assistantbot/);
    assert.equal(letter.text.includes('&amp;'), false);
  }
  const plain = setupLetter(setupLink('aide.win', 'site_0123456789abcdef', ''), '');
  assert.equal(plain.subject, 'Настройка Aide');
  assert.equal(plain.text.includes('Тариф:'), false);
});
