/**
 * Локальное назначение: ~/backups/<kind>/<stamp>. Каталоги наборов не смешиваются.
 * Вызов: [destinations](../destinations.mjs).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { KIND_TITLE, backupsRoot } from '../kinds.mjs';
import { pruneBackups } from '../snapshot.mjs';
import { readConfig } from '../store.mjs';

export const localDestination = {
  id: 'local',
  title: 'Локально',
  inDialog: true,
  configured() { return true; },
  async store(snap, { env }) {
    const root = backupsRoot(env);
    const finalDir = path.join(root, snap.kind, snap.stamp);
    await fs.mkdir(path.dirname(finalDir), { recursive: true, mode: 0o700 });
    await fs.chmod(root, 0o700);
    await fs.chmod(path.dirname(finalDir), 0o700);
    await fs.rename(snap.dir, finalDir);
    await fs.chmod(finalDir, 0o700);
    await pruneBackups(root, snap.kind, (await readConfig(env)).keep);
    return { message: `${KIND_TITLE[snap.kind]}: локальная копия ${snap.stamp}` };
  },
};
