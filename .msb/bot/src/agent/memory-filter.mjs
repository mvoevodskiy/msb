/**
 * Shared memory for one turn: sections marked for another bot or project are left
 * out, and the rest fits a size budget (newest sections kept; the full file stays
 * readable by path). Marks: "[бот: id]" and "[проект: имя]" in a section heading
 * or its first line; unmarked sections are shared. Checks: tests/memory-filter.test.mjs.
 */
export const MEMORY_BUDGET = 16000;

function sections(text) {
  const parts = [];
  let current = [];
  for (const line of String(text || '').split('\n')) {
    if (/^#{1,3}\s/.test(line) && current.length) { parts.push(current.join('\n')); current = []; }
    current.push(line);
  }
  if (current.length) parts.push(current.join('\n'));
  return parts;
}

function marks(section, kind) {
  const head = section.split('\n').slice(0, 2).join(' ');
  return [...head.matchAll(new RegExp('\\[' + kind + ':\\s*([^\\]]+)\\]', 'giu'))]
    .flatMap(m => m[1].split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
}

export function filterMemory(text, { botId, projects = [], budget = MEMORY_BUDGET, file } = {}) {
  const wantProjects = new Set(projects.filter(Boolean).map(p => String(p).toLowerCase()));
  const bot = String(botId || '').toLowerCase();
  const kept = sections(text).filter(section => {
    const bots = marks(section, 'бот');
    const proj = marks(section, 'проект');
    if (bots.length && !bots.includes(bot)) return false;
    if (proj.length && !proj.some(p => wantProjects.has(p))) return false;
    return true;
  });
  const total = kept.join('\n').trim();
  if (total.length <= budget) return { text: total, trimmed: false };
  // Keep the head (usually the owner's standing facts) and the newest tail.
  const out = [];
  let left = budget;
  const head = kept[0] && kept[0].length < budget / 4 ? kept.shift() : null;
  if (head) left -= head.length;
  const tail = [];
  for (let i = kept.length - 1; i >= 0 && kept[i].length <= left; i--) { tail.unshift(kept[i]); left -= kept[i].length; }
  if (head) out.push(head);
  out.push('[…более ранние записи пропущены по объёму' + (file ? '; полный файл: ' + file : '') + ']', ...tail);
  return { text: out.join('\n').trim(), trimmed: true };
}
