/**
 * Запись тела ответа в файл режима 0600. Скачивание облачной копии перед возвратом.
 * Вызов: [Яндекс.Диск](./destinations/yandex.mjs), [Google Drive](./destinations/gdrive.mjs).
 */
import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export async function writeHttpBody(response, file) {
  if (!response?.ok) throw new Error('Не удалось скачать копию');
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  if (response.body) {
    await pipeline(Readable.fromWeb(response.body), createWriteStream(file, { mode: 0o600 }));
  } else if (typeof response.arrayBuffer === 'function') {
    await fs.writeFile(file, Buffer.from(await response.arrayBuffer()), { mode: 0o600 });
  } else {
    throw new Error('Не удалось скачать копию');
  }
  await fs.chmod(file, 0o600);
}
