/**
 * Кнопки перехода из темы напоминаний в рабочую тему.
 * Чужой бот получает пакет и открывает тему сам.
 * Ответ текстом разбирает [ingress](../../digest/ingress.mjs).
 */
import { botId } from '../../paths.mjs';
import { deliverHere } from '../../digest/apply.mjs';
import { enqueueHandoff } from '../../digest/handoff.mjs';
import { readBoard } from '../../digest/store.mjs';
import { UNHANDLED } from './shared.mjs';

export async function handleDigestRoute({ data, bot, cfg, show }) {
  const match = /^dg:([oxnc]):([0-9a-f]{8})(?::(\d+))?$/.exec(data || '');
  if (!match) return UNHANDLED;
  const [, action, id, threadRaw] = match;
  const board = await readBoard();
  const item = board.items.find(row => row.id === id);
  if (!item) return show({ text: 'Этого пункта уже нет.' });
  const destThreadId = threadRaw ? Number(threadRaw) : null;
  const pkg = {
    ...item,
    destThreadId: action === 'o' || action === 'x' ? destThreadId : null,
    create: action === 'n' || action === 'c',
  };
  if (!pkg.destThreadId && !pkg.create) return show({ text: 'Не вижу, куда перенести.' });
  if (item.sourceBot === botId()) {
    try {
      if (await deliverHere(pkg, bot.api, cfg.adminId)) {
        return show({ text: 'Перенес контекст в тему. Исходная сессия не изменялась.' });
      }
    } catch { /* пакет остаётся во входящих и доедет следующим тиком */ }
  }
  await enqueueHandoff(item.sourceBot, pkg);
  return show({
    text: `Контекст передан боту ${item.sourceBot}. Он положит его в тему до первого рабочего хода. Пока пакет не принят, обсуждение там не начинается.`,
  });
}
