/**
 * Сроки, отказ и текст писем разбора бесед.
 * Доска — [store](./store.mjs), находки — [signals](./signals.mjs),
 * отправка — [tick](./tick.mjs). Проверки: [digest-board](../../tests/digest-board.test.mjs).
 */

export const DIGEST_TOPIC_NAME = 'Напоминания и идеи';
export const REMINDER_GAP_MS = 7 * 24 * 60 * 60 * 1000;
export const IDEA_GAP_MS = 21 * 24 * 60 * 60 * 1000;
export const MAX_SENDS = 3;
export const WEEKDAYS = [1, 2, 3, 4, 5, 6, 0];
export const WEEKDAY_LABEL = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];

const REJECTION = new Set([
  'не надо', 'не нужно', 'не интересно', 'забудь', 'не напоминай', 'не предлагай',
  'убери', 'удали', 'отмена', 'не стоит', 'пропусти', 'нет', 'не хочу', 'хватит',
]);

export function defaultSettings() {
  return { reminderDays: [1, 4], ideaDays: [2], reminderHour: 9, ideaHour: 15 };
}

export function emptyBoard() {
  return {
    version: 1,
    settings: defaultSettings(),
    slots: {},
    inflight: null,
    topicThreadId: null,
    items: [],
    tombstones: [],
    ask: null,
    deliveries: [],
  };
}

export function localParts(date, timeZone = 'Europe/Moscow') {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', hourCycle: 'h23',
  });
  const part = Object.fromEntries(fmt.formatToParts(date).filter(row => row.type !== 'literal').map(row => [row.type, row.value]));
  const weekday = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[part.weekday];
  return { weekday, dayKey: `${part.year}-${part.month}-${part.day}`, hour: Number(part.hour) };
}

export function gapMs(kind) {
  return kind === 'idea' ? IDEA_GAP_MS : REMINDER_GAP_MS;
}

export function fingerprint(kind, claim) {
  const text = String(claim || '').toLowerCase().replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  return `${kind}:${text.slice(0, 180)}`;
}

export function slotDue(board, kind, local) {
  const settings = { ...defaultSettings(), ...board.settings };
  const days = kind === 'idea' ? settings.ideaDays : settings.reminderDays;
  const hour = kind === 'idea' ? settings.ideaHour : settings.reminderHour;
  if (!days.includes(local.weekday) || local.hour !== hour) return false;
  return board.slots?.[kind] !== local.dayKey;
}

export function itemDue(item, now) {
  if (!item || item.status !== 'open' || item.sentCount >= MAX_SENDS) return false;
  if (!item.lastSentAt) return true;
  return now - item.lastSentAt >= gapMs(item.kind);
}

/** Новая находка, повтор после паузы или возврат владельца к погасшему пункту. */
export function reconcile(board, findings, now) {
  const tombstones = new Set((board.tombstones || []).map(row => row.fingerprint));
  const items = (board.items || []).map(item => ({ ...item }));
  for (const finding of findings) {
    if (!finding?.fingerprint || tombstones.has(finding.fingerprint)) continue;
    const existing = items.find(item => item.fingerprint === finding.fingerprint);
    if (!existing) {
      items.push({
        id: finding.id,
        kind: finding.kind,
        claim: finding.claim,
        why: finding.why,
        sourceBot: finding.sourceBot,
        sourceTopic: finding.sourceTopic || '',
        sourceThreadId: finding.sourceThreadId || null,
        excerpt: finding.excerpt || '',
        fingerprint: finding.fingerprint,
        status: 'open',
        sentCount: 0,
        lastSentAt: null,
        createdAt: now,
        ownerText: '',
      });
      continue;
    }
    const returned = existing.status === 'dark' && finding.ownerReturned
      && existing.darkAt && finding.returnedAt > existing.darkAt;
    if (!returned) continue;
    existing.status = 'open';
    existing.sentCount = 0;
    existing.lastSentAt = null;
    existing.darkAt = null;
    existing.claim = finding.claim;
    existing.why = finding.why;
    existing.excerpt = finding.excerpt || existing.excerpt;
  }
  return { items, outgoing: items.filter(item => itemDue(item, now)) };
}

export function isRejection(text) {
  const body = String(text || '').trim().toLowerCase().replace(/[.!…]+$/u, '');
  return REJECTION.has(body);
}

export function classifyReply(text, count) {
  const raw = String(text || '').trim();
  const numbered = /^(?:пункт\s+|по\s+)?(\d{1,2})\s*[).:\-–]?\s*([\s\S]*)$/i.exec(raw);
  let index = null;
  let body = raw;
  if (numbered) {
    index = Number(numbered[1]) - 1;
    body = numbered[2].trim();
  } else if (count === 1) index = 0;
  const chosen = index !== null && index >= 0 && index < count;
  if (!chosen) return { action: 'ask' };
  if (body === '') return { action: 'discuss', index };
  if (isRejection(body)) return { action: 'reject', index };
  return { action: 'discuss', index };
}

export function packageText(item) {
  const lines = [
    `Контекст из темы «${item.sourceTopic || 'без темы'}» бота ${item.sourceBot}.`,
    'Исходная сессия не изменялась.',
    '',
    item.kind === 'idea' ? 'Идея' : 'Напоминание',
    item.claim,
    item.why,
  ];
  if (item.excerpt) lines.push('', 'Опора:', item.excerpt);
  if (item.ownerText) lines.push('', 'Слова владельца:', item.ownerText);
  return lines.join('\n');
}
