// Шина событий. Каждый транспорт доставляет сам. Отказ одного не отменяет остальные.
// Повтор успешной доставки тем же транспортом не уходит. Проверка: tests/notify.test.mjs.

import path from 'node:path';
import { readJson, writeJsonAtomic } from '../util.mjs';

export function createBus({ transports = [], dataDir }) {
  const file = path.join(dataDir, 'jobs', 'deliveries.json');

  async function sent() {
    const data = await readJson(file, []);
    return new Set(Array.isArray(data) ? data : []);
  }

  return {
    async publish(event) {
      const done = await sent();
      const results = [];
      for (const transport of transports) {
        const key = `${transport.name}:${event.id}`;
        if (done.has(key)) {
          results.push({ transport: transport.name, status: 'duplicate' });
          continue;
        }
        let outcome;
        try {
          outcome = await transport.send(event);
        } catch {
          outcome = { status: 'failed' };
        }
        if (outcome?.status === 'sent') done.add(key);
        results.push({ transport: transport.name, status: outcome?.status || 'failed' });
      }
      await writeJsonAtomic(file, [...done]);
      return results;
    },
  };
}
