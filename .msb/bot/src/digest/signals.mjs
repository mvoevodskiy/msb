/**
 * Забытое и идеи, которые видны из задач и текстов без модели.
 * Модель добавляет свои пункты через [interpret](./interpret.mjs).
 * Пустой результат — норма: письмо тогда не шлётся.
 * Проверки: [digest-board](../../tests/digest-board.test.mjs).
 */
import { randomBytes } from 'node:crypto';
import { fingerprint } from './policy.mjs';

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export function newItemId() {
  return randomBytes(4).toString('hex');
}

export function evidenceFindings(corpus, kind, now) {
  return kind === 'idea' ? repeatedIdeas(corpus, now) : stalledReminders(corpus, now);
}

/** Погасший пункт оживает, только если владелец сам вернулся к нему после гашения. */
export function markOwnerReturns(findings, board, corpus) {
  const list = [...findings];
  for (const item of board.items || []) {
    if (item.status !== 'dark' || !item.darkAt) continue;
    const at = mentionAfter(corpus, item, item.darkAt);
    if (!at) continue;
    const existing = list.find(row => row.fingerprint === item.fingerprint);
    if (existing) {
      existing.ownerReturned = true;
      existing.returnedAt = at;
      continue;
    }
    list.push({
      id: newItemId(), kind: item.kind, claim: item.claim, why: item.why,
      excerpt: item.excerpt || '', sourceBot: item.sourceBot, sourceTopic: item.sourceTopic || '',
      sourceThreadId: item.sourceThreadId || null, fingerprint: item.fingerprint,
      ownerReturned: true, returnedAt: at,
    });
  }
  return list;
}

function mentionAfter(corpus, item, after) {
  const quoted = /«([^»]{4,})»/u.exec(item.claim || '')?.[1];
  const needles = [item.excerpt, quoted]
    .map(value => String(value || '').trim().toLowerCase())
    .filter(value => value.length >= 4);
  let best = 0;
  for (const bot of corpus.bots || []) {
    for (const topic of bot.topics || []) {
      if (topic.digest || !(topic.mtimeMs > after)) continue;
      const hay = topic.tail.toLowerCase();
      if (!needles.some(needle => hay.includes(needle))) continue;
      if (topic.mtimeMs > best) best = topic.mtimeMs;
    }
  }
  return best || null;
}

export function stalledReminders(corpus, now) {
  const out = [];
  for (const task of corpus.tasks || []) {
    if (task.enabled === false || !task.title) continue;
    const created = Date.parse(task.createdAt || '') || now;
    const lastOk = latestOk(corpus.runs, task.id);
    const everyMs = Math.max(Number(task.everyHours) || 24, 24) * 2 * 60 * 60 * 1000;
    const healthy = lastOk && now - lastOk < everyMs;
    if (healthy) continue;
    if (!lastOk && now - created < WEEK_MS) continue;
    const mention = latestMention(corpus, task.title, now);
    if (mention && now - mention < WEEK_MS) continue;
    const source = sourceOf(corpus, task.title) || { id: 'default', name: '', threadId: null };
    const claim = `Задача «${task.title}» без движения`;
    out.push(finding('reminder', claim,
      'Она включена, успешного прогона нет, и в беседах за неделю она не звучала.',
      source, task.title));
  }
  return out;
}

export function repeatedIdeas(corpus, now) {
  const seen = new Map();
  for (const bot of corpus.bots || []) {
    for (const topic of bot.topics || []) {
      if (topic.digest) continue;
      for (const chunk of userChunks(topic.tail)) {
        const key = normalize(chunk);
        if (key.length < 80) continue;
        const row = seen.get(key) || { count: 0, excerpt: chunk.trim(), bot, topic, mtimeMs: 0 };
        row.count += 1;
        if ((topic.mtimeMs || 0) >= row.mtimeMs) {
          row.mtimeMs = topic.mtimeMs || 0;
          row.bot = bot;
          row.topic = topic;
          row.excerpt = chunk.trim();
        }
        seen.set(key, row);
      }
    }
  }
  const ideas = [];
  for (const row of [...seen.values()].sort((a, b) => b.count - a.count || b.excerpt.length - a.excerpt.length)) {
    if (row.count < 2 || coversTask(corpus.tasks, row.excerpt)) continue;
    const claim = `Поставить на регулярное исполнение: ${clip(row.excerpt, 160)}`;
    ideas.push(finding('idea', claim,
      `Это уже разбиралось ${row.count} раза как разовая работа, а задачи по расписанию с таким текстом нет.`,
      { id: row.bot.id, name: row.topic.name, threadId: row.topic.threadId },
      row.excerpt, row.mtimeMs > 0 ? row.mtimeMs : now));
    if (ideas.length >= 3) break;
  }
  return ideas;
}

export function groundedModelFindings(corpus, items, kind) {
  const out = [];
  for (const item of items || []) {
    if (item?.kind && item.kind !== kind) continue;
    const claim = String(item?.claim || '').trim();
    const why = String(item?.why || '').trim();
    const excerpt = String(item?.excerpt || '').trim();
    if (claim.length < 12 || why.length < 12 || excerpt.length < 20) continue;
    const slice = excerpt.toLowerCase().slice(0, 40);
    const source = findExcerpt(corpus, slice);
    if (!source) continue;
    out.push(finding(kind, claim, why, source, excerpt));
  }
  return out;
}

function finding(kind, claim, why, source, excerpt, returnedAt = 0) {
  return {
    id: newItemId(),
    kind,
    claim,
    why,
    excerpt,
    sourceBot: source.id,
    sourceTopic: source.name || '',
    sourceThreadId: source.threadId || null,
    fingerprint: fingerprint(kind, claim),
    ownerReturned: false,
    returnedAt,
  };
}

function latestOk(runs, taskId) {
  let best = 0;
  for (const run of runs || []) {
    if (run.taskId !== taskId || !run.ok) continue;
    const at = Date.parse(run.at);
    if (at > best) best = at;
  }
  return best || null;
}

function latestMention(corpus, title, now) {
  const needle = title.trim().toLowerCase();
  if (needle.length < 4) return null;
  let best = null;
  for (const bot of corpus.bots || []) {
    for (const topic of bot.topics || []) {
      if (topic.digest || !topic.tail.toLowerCase().includes(needle)) continue;
      const at = topic.mtimeMs || now;
      if (best === null || at > best) best = at;
    }
  }
  return best;
}

function sourceOf(corpus, title) {
  const needle = title.trim().toLowerCase();
  let best = null;
  for (const bot of corpus.bots || []) {
    for (const topic of bot.topics || []) {
      if (topic.digest || !topic.tail.toLowerCase().includes(needle)) continue;
      if (!best || (topic.mtimeMs || 0) >= best.mtimeMs) {
        best = { id: bot.id, name: topic.name, threadId: topic.threadId, mtimeMs: topic.mtimeMs || 0 };
      }
    }
  }
  return best;
}

function findExcerpt(corpus, slice) {
  for (const bot of corpus.bots || []) {
    for (const topic of bot.topics || []) {
      if (!topic.digest && topic.tail.toLowerCase().includes(slice)) {
        return { id: bot.id, name: topic.name, threadId: topic.threadId };
      }
    }
  }
  return null;
}

function userChunks(tail) {
  const marked = String(tail || '').split(/---\s*пользователь\s*/i).slice(1);
  const source = marked.length ? marked.map(chunk => chunk.split(/\n---\s*/)[0]) : [String(tail || '')];
  return source.flatMap(chunk => chunk.split(/\n\s*\n/)).map(chunk => chunk.trim()).filter(Boolean);
}

function coversTask(tasks, excerpt) {
  const words = new Set(normalize(excerpt).split(' ').filter(word => word.length > 3));
  const probe = normalize(excerpt).slice(0, 40);
  return (tasks || []).some(task => {
    const hay = normalize(`${task.title || ''} ${task.prompt || ''}`);
    if (probe.length >= 24 && hay.includes(probe)) return true;
    let shared = 0;
    for (const word of hay.split(' ')) if (words.has(word)) shared += 1;
    return shared >= 4;
  });
}

function normalize(text) {
  return String(text || '').toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
}

function clip(text, max) {
  const value = text.replace(/\s+/g, ' ').trim();
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}
