// Код брони сервера для ссылки с сайта: r-<26 символов base32>, 128 бит случайности.
// Код лежит на сервере пула как reserved_for = tag:<код>. Сервер занят — код мёртв (одноразовый, привязан к серверу).
// Возврат денег снимает бронь по коду (inventory.release). Проверка: tests/ref-code.test.mjs.

import { randomBytes } from 'node:crypto';

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

export function newRefCode() {
  const bytes = randomBytes(16);
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return 'r-' + out;
}

export function isRefCode(value) {
  return /^r-[a-z2-7]{26}$/.test(String(value || ''));
}

/** Код в нижнем регистре или пустая строка. */
export function cleanRefCode(value) {
  const code = String(value || '').trim().toLowerCase();
  return isRefCode(code) ? code : '';
}

/** Ключ брони из кода или пустая строка. */
export function refReserveKey(value) {
  const code = String(value || '').trim().toLowerCase();
  return isRefCode(code) ? 'tag:' + code : '';
}
