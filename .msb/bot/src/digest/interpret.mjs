/**
 * Ответ модели на корпус: только JSON, без пункта «для галочки».
 * Пустой список и выдуманная опора отбрасываются в [signals](./signals.mjs).
 * Проверки: [digest-board](../../tests/digest-board.test.mjs).
 */

const KINDS = { reminder: 'напоминания о забытом', idea: 'новые идеи' };

export function buildPrompt(corpus, kind) {
  const lines = [
    `Разбери беседы владельца и верни только ${KINDS[kind]}.`,
    'Ответ — один JSON-объект {"items":[{"claim":"...","why":"...","excerpt":"..."}]} без пояснений.',
    'Пункт нужен, только если он закрывает реальную потребность.',
    'excerpt — дословный кусок из корпуса ниже, не короче 20 символов.',
    'Если полезного нет, верни {"items":[]}. Не заполняй список для вида.',
  ];
  if (kind === 'reminder') {
    lines.push('Напоминание — потребность, которая звучала и не стала задачей. Уже идущие по расписанию задачи не предлагай.');
  } else {
    lines.push('Идея может вытекать из повторяющейся разовой работы, даже если владелец не просил расписание. Не повторяй то, что уже обсуждалось как готовое решение.');
  }
  lines.push('', 'Задачи:');
  for (const task of (corpus.tasks || []).slice(0, 40)) {
    lines.push(`- ${task.enabled === false ? 'выключена' : 'включена'}: ${task.title || task.prompt || ''}`);
  }
  lines.push('', 'Беседы:');
  let budget = 24_000;
  for (const bot of corpus.bots || []) {
    for (const topic of bot.topics || []) {
      if (topic.digest || !topic.tail.trim() || budget <= 0) continue;
      const block = `\n[${bot.id} / ${topic.name || topic.threadId}]\n${topic.tail.slice(-4000)}`;
      lines.push(block.slice(0, budget));
      budget -= block.length;
    }
  }
  return lines.join('\n');
}

export function parseModelItems(text) {
  const raw = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return [];
  try {
    const data = JSON.parse(raw.slice(start, end + 1));
    return Array.isArray(data.items) ? data.items : [];
  } catch {
    return [];
  }
}
