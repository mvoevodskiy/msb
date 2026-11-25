#!/usr/bin/env node
import './shared/preload.mjs';
/**
 * Точка входа MSB: shared profile, нативный Claude, подготовка провайдеров, ядро.
 * Навигация: [Ядро](./OPEN-CORE.md), [main](./src/main.mjs), [провайдеры](./src/providers/README.md).
 * Закрытый бандл снят; откат выпуска восстанавливает предыдущий код из release backup.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveNativeClaude, isNativeClaudeFile } from './shared/claude-binary.mjs';
import { prepare } from './src/providers/install.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function findRealClaude() {
  const native = resolveNativeClaude();
  if (native) return native;
  const found = spawnSync('bash', ['-lc', 'type -P claude || true'], { encoding: 'utf8' });
  const candidate = (found.stdout || '').trim().split('\n').filter(Boolean)[0];
  if (candidate && isNativeClaudeFile(candidate)) return candidate;
  return null;
}

if (!process.env.MSB_REAL_CLAUDE) {
  const real = findRealClaude();
  if (real) process.env.MSB_REAL_CLAUDE = real;
  else console.error('[msb] WARNING: real claude not found — Claude provider will fail until installed');
}

await prepare();

const { main } = await import(pathToFileURL(path.join(__dirname, 'src', 'main.mjs')).href);
await main();
