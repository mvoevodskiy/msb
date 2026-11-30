// Состав поставки по тарифу. На младшем нет пути опции старшего.
// Вход: тариф и каталог исходников. Выход: список путей или собранный каталог.
// Проверка: tests/jobs.test.mjs.

import fsp from 'node:fs/promises';
import path from 'node:path';

export const BASE_PATHS = Object.freeze([
  'bootstrap/',
  '.msb/bot/',
  'systemd/msb-bot@.service',
]);

export const EXTENSIONS_PATH = '.msb/bot/src/providers/local-ext/';

export function deliveryPaths(tariff) {
  const paths = [...BASE_PATHS];
  if (tariff?.extensions) paths.push(EXTENSIONS_PATH);
  return paths;
}

export function higherOptionLeaked(lowerPaths, optionPath) {
  return lowerPaths.includes(optionPath);
}

function blocked(rel, skip) {
  const norm = rel.split(path.sep).join('/');
  return skip.some((prefix) => norm === prefix.replace(/\/$/, '') || norm.startsWith(prefix));
}

export async function packDelivery(sourceDir, destDir, tariff) {
  const skip = tariff?.extensions ? [] : [EXTENSIONS_PATH];
  await fsp.rm(destDir, { recursive: true, force: true });
  await copyDir(sourceDir, destDir, sourceDir, skip);
}

async function copyDir(from, destRoot, sourceRoot, skip) {
  const entries = await fsp.readdir(from, { withFileTypes: true });
  for (const entry of entries) {
    const abs = path.join(from, entry.name);
    const rel = path.relative(sourceRoot, abs);
    if (blocked(rel, skip)) continue;
    const dest = path.join(destRoot, rel);
    if (entry.isDirectory()) {
      await fsp.mkdir(dest, { recursive: true });
      await copyDir(abs, destRoot, sourceRoot, skip);
    } else if (entry.isFile()) {
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      await fsp.copyFile(abs, dest);
    }
  }
}
