// Журнал платежей. Номер карты не хранится. Проверка: tests/tbank.test.mjs.

import path from 'node:path';
import { readJson, writeJsonAtomic } from '../util.mjs';

export function createPaymentLedger(dataDir) {
  const file = path.join(dataDir, 'jobs', 'payments.json');

  async function all() {
    const data = await readJson(file, []);
    return Array.isArray(data) ? data : [];
  }

  async function write(rows) {
    await writeJsonAtomic(file, rows);
  }

  return {
    async add(row) {
      const rows = await all();
      rows.push(row);
      await write(rows);
      return row;
    },
    async save(row) {
      const rows = await all();
      const idx = rows.findIndex((item) => item.order_id === row.order_id);
      if (idx >= 0) rows[idx] = row;
      else rows.push(row);
      await write(rows);
      return row;
    },
    async byOrder(orderId) {
      return (await all()).find((item) => item.order_id === orderId) || null;
    },
    async byPayment(paymentId) {
      return (await all()).find((item) => item.payment_id === String(paymentId || '')) || null;
    },
    async forInstallation(installationId) {
      return (await all()).filter((item) => item.installation_id === installationId);
    },
  };
}
