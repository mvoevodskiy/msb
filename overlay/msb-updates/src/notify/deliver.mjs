// Тексты предупреждений. Ссылка на оплату появляется только в окне продления.
// Вход: свежие отметки часов и результат продления. Выход: доставка. Проверка: tests/notify.test.mjs.

import { collectDue } from '../jobs/clock.mjs';

export function warnText({ mark, rebill, amount }) {
  if (rebill) return `Через ${mark} дн. спишем ${amount} ₽.`;
  return `Через ${mark} дн. доступ кончится. Ссылку на оплату пришлём за сутки.`;
}

export async function deliverDue({ jobs, charges, bus, dataDir, now = new Date(), clients = null }) {
  const fresh = await collectDue(jobs, dataDir, now, clients);
  const numbers = await jobs.readNumbers();
  for (const item of fresh) {
    const sub = await jobs.subscription(item.installation_id);
    const price = numbers.tariffs?.[sub?.tariff_id]?.price_month || 0;
    const state = await charges.get(item.installation_id);
    if (item.kind === 'warn') {
      await bus.publish({
        id: `${item.installation_id}:warn:${item.mark}:${item.period_end}`,
        kind: 'warn',
        installationId: item.installation_id,
        text: warnText({ mark: item.mark, rebill: Boolean(state.rebill_id), amount: price }),
      });
    }
    if (item.kind === 'kz') {
      await bus.publish({
        id: `${item.installation_id}:ended:${item.mark}`,
        kind: 'ended',
        installationId: item.installation_id,
        text: 'Оплаченный период кончился. Обновления остановлены.',
      });
    }
  }
  return fresh;
}

export async function deliverRenewals(rows, bus) {
  for (const item of rows || []) {
    if ((item.step === 'pay_link' || item.step === 'parent_init') && item.paymentUrl) {
      await bus.publish({
        id: `${item.installation_id}:pay:${item.orderId || item.paymentUrl}`,
        kind: 'pay_link',
        installationId: item.installation_id,
        text: `Оплатите доступ: ${item.paymentUrl}`,
      });
    }
    if (item.step === 'charge' && item.status === 'confirmed') {
      await bus.publish({
        id: `${item.installation_id}:charged:${item.paymentId || item.orderId}`,
        kind: 'charged',
        installationId: item.installation_id,
        text: 'Списание прошло, доступ продлён.',
      });
    }
    if (item.status === 'failed') {
      await bus.publish({
        id: `${item.installation_id}:failed:${item.paymentId || item.orderId || item.step}`,
        kind: 'charge_failed',
        installationId: item.installation_id,
        text: 'Списание не прошло. Следующая попытка будет последней, если она ещё не использована.',
      });
    }
  }
}
