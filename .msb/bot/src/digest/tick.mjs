/**
 * Два ритма основного бота: напоминания и идеи отдельными письмами.
 * Пустой список и пункт, у которого срок не вышел, письмо не создают.
 * Модель необязательна: без неё остаются задачи без движения и повтор разовой работы.
 * Проверки: [digest-board](../../tests/digest-board.test.mjs).
 */
import { botId } from '../paths.mjs';
import { loadState } from '../state.mjs';
import { escapeHtml } from '../telegram/edit.mjs';
import { readCorpus } from './corpus.mjs';
import { buildPrompt, parseModelItems } from './interpret.mjs';
import { localParts, reconcile, slotDue } from './policy.mjs';
import { evidenceFindings, groundedModelFindings, markOwnerReturns } from './signals.mjs';
import { readBoard, updateBoard } from './store.mjs';

const KINDS = ['reminder', 'idea'];
const INFLIGHT_MS = 10 * 60 * 1000;

export function formatList(kind, items) {
  const lines = [`<b>${kind === 'idea' ? 'Идеи' : 'Напоминания'}</b>`, ''];
  items.forEach((item, index) => {
    lines.push(`${index + 1}. ${escapeHtml(item.claim)}`);
    lines.push(escapeHtml(item.why));
    if (item.sourceTopic) lines.push(`Тема: ${escapeHtml(item.sourceTopic)} · ${escapeHtml(item.sourceBot)}`);
    lines.push('');
  });
  lines.push(items.length > 1
    ? 'Ответь номером. «Не надо» стирает пункт и больше его не поднимает.'
    : 'Ответь на этот пункт. «Не надо» стирает его навсегда.');
  return lines.join('\n');
}

export async function runDigestTick({
  env = process.env, now = Date.now(), tz, complete, send, ensureTopic, log = () => {},
} = {}) {
  if (botId(env) !== 'default') return { sent: false, reason: 'not-main' };
  const zone = tz || (await loadState(env)).state.timezone || env.MSB_TIMEZONE || 'Europe/Moscow';
  const local = localParts(new Date(now), zone);
  const results = [];
  for (const kind of KINDS) {
    results.push(await runKind({ env, now, local, kind, complete, send, ensureTopic, log }));
  }
  return { sent: results.some(row => row.sent), results };
}

async function runKind({ env, now, local, kind, complete, send, ensureTopic, log }) {
  const key = `${kind}:${local.dayKey}`;
  const before = await readBoard(env);
  if (!slotDue(before, kind, local)) return { kind, sent: false, reason: 'not-due' };
  if (before.inflight?.key === key && now - before.inflight.at < INFLIGHT_MS) return { kind, sent: false, reason: 'busy' };
  await updateBoard(board => {
    board.inflight = { key, at: now };
    return board;
  }, env);

  try {
    const corpus = await readCorpus(env);
    const board = await readBoard(env);
    let findings = markOwnerReturns(evidenceFindings(corpus, kind, now), board, corpus);
    if (complete && hasConversation(corpus)) {
      try {
        const text = await complete(buildPrompt(corpus, kind), { signal: AbortSignal.timeout(90_000) });
        findings = findings.concat(groundedModelFindings(corpus, parseModelItems(text), kind));
      } catch (error) {
        if (error?.code === 'DIGEST_BUSY') throw error;
        log(`[msb/digest] model skipped: ${error.message}`);
      }
    }
    let outgoing = [];
    await updateBoard(current => {
      const merged = reconcile(current, findings, now);
      current.items = merged.items;
      outgoing = merged.outgoing.filter(item => item.kind === kind);
      if (!outgoing.length) {
        current.slots[kind] = local.dayKey;
        current.inflight = null;
      }
      return current;
    }, env);
    if (!outgoing.length) return { kind, sent: false, reason: 'empty' };

    const threadId = ensureTopic ? await ensureTopic().catch(error => {
      log(`[msb/digest] topic: ${error.message}`);
      return null;
    }) : null;
    const batch = fit(kind, outgoing);
    const sent = await sendBatch(send, kind, threadId, batch, env);
    await updateBoard(current => {
      const ids = new Set(batch.map(item => item.id));
      for (const item of current.items) {
        if (!ids.has(item.id)) continue;
        item.sentCount = (item.sentCount || 0) + 1;
        item.lastSentAt = now;
        if (item.sentCount >= 3) {
          item.status = 'dark';
          item.darkAt = now;
        }
      }
      const delivery = { messageId: sent?.message_id ?? sent?.messageId ?? null, ids: [...ids], at: now, kind };
      current.deliveries = [...(current.deliveries || []), delivery].slice(-20);
      current.slots[kind] = local.dayKey;
      current.inflight = null;
      return current;
    }, env);
    return { kind, sent: true, count: batch.length };
  } catch (error) {
    await updateBoard(board => {
      if (board.inflight?.key === key) board.inflight = null;
      return board;
    }, env).catch(() => {});
    throw error;
  }
}

async function sendBatch(send, kind, threadId, batch, env) {
  const text = formatList(kind, batch);
  try {
    return await send({ kind, threadId, text, items: batch });
  } catch (error) {
    if (!threadId) throw error;
    await updateBoard(board => {
      board.topicThreadId = null;
      return board;
    }, env);
    return send({ kind, threadId: null, text, items: batch });
  }
}

function hasConversation(corpus) {
  return (corpus.bots || []).some(bot => bot.topics.some(topic => !topic.digest && topic.tail.trim()));
}

function fit(kind, items) {
  const batch = [];
  for (const item of items) {
    batch.push(item);
    if (formatList(kind, batch).length > 3800) {
      batch.pop();
      break;
    }
  }
  return batch.length ? batch : items.slice(0, 1);
}
