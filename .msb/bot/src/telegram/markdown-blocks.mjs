/**
 * Common Markdown blocks → Telegram markup, independent of agent and model.
 * Models answer either in Telegram HTML (the runtime hint asks for it) or in
 * Markdown (headings, lists, task lists, quotes, rules). Both must render.
 * Code regions are already placeholders when these run.
 * Rich output: [rich-message](./rich-message.mjs). Classic output: [response](./response.mjs).
 */

const HR = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const QUOTE = /^ {0,3}>/;
const ITEM = /^( *)(?:([-*+•])|(\d{1,9})[.)])[ \t]+(.*)$/;
const BARE_TASK = /^( *)\[([ xX])\][ \t]+(.*)$/;
const TASK = /^\[([ xX])\](?:[ \t]+(.*))?$/;
const TABLE_SEP = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*#*[ \t]*$/;

const isTableSep = (line) => line.includes('|') && TABLE_SEP.test(line);
const isTableStart = (lines, i) => i + 1 < lines.length && lines[i].includes('|')
  && !isTableSep(lines[i]) && isTableSep(lines[i + 1]);
const isHeading = (line) => /^ {0,3}#{1,6}(?:[ \t]+\S.*)?[ \t]*$/.test(line);

function splitRow(line) {
  let source = line.trim();
  if (source.startsWith('|')) source = source.slice(1);
  if (source.endsWith('|') && !source.endsWith('\\|')) source = source.slice(0, -1);
  const cells = [];
  let current = '';
  for (let i = 0; i < source.length; i++) {
    if (source[i] === '\\' && source[i + 1] === '|') { current += '|'; i++; continue; }
    if (source[i] === '|') { cells.push(current.trim()); current = ''; continue; }
    current += source[i];
  }
  cells.push(current.trim());
  return cells;
}

const visibleWidth = (text) => [...text.replace(/<[^>]*>/g, '').replace(/&(?:amp|lt|gt|quot|#\d+|#x[0-9a-f]+);/gi, 'x')].length;

/** Classic Telegram HTML has no tables: aligned monospace block. Cells arrive already rendered. */
export function tableToPre(header, rows) {
  const columns = Math.max(header.length, ...rows.map((row) => row.length), 1);
  const grid = [header, ...rows].map((row) => Array.from({ length: columns }, (_, i) => row[i] ?? ''));
  const widths = Array.from({ length: columns }, (_, i) => Math.max(...grid.map((row) => visibleWidth(row[i]))));
  const line = (row) => row.map((cell, i) => cell + ' '.repeat(Math.max(0, widths[i] - visibleWidth(cell)))).join(' │ ').trimEnd();
  const rule = widths.map((w) => '─'.repeat(Math.max(1, w))).join('─┼─');
  return '<pre>' + [line(grid[0]), rule, ...grid.slice(1).map(line)].join('\n') + '</pre>';
}

function parseItem(line) {
  if (HR.test(line)) return null;
  const item = ITEM.exec(line);
  if (item) {
    const task = TASK.exec(item[4]);
    return {
      indent: item[1].length,
      ordered: item[3] !== undefined,
      start: item[3] !== undefined ? Number(item[3]) : null,
      task: task ? task[1].toLowerCase() === 'x' : null,
      text: task ? (task[2] ?? '') : item[4],
    };
  }
  const bare = BARE_TASK.exec(line);
  if (bare) {
    return { indent: bare[1].length, ordered: false, start: null, task: bare[2].toLowerCase() === 'x', text: bare[3] };
  }
  return null;
}

const taskMark = (task) => (task === null ? null : task ? '✅' : '⬜');

function collectList(lines, start) {
  const items = [];
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    const item = parseItem(line);
    if (item) { items.push({ ...item, extra: [] }); i++; continue; }
    if (!items.length) break;
    if (!line.trim()) {
      if (i + 1 < lines.length && parseItem(lines[i + 1])) { i++; continue; }
      break;
    }
    if (/^\s*\x00\d+\x00\s*$/.test(line) || isHeading(line) || HR.test(line) || QUOTE.test(line) || isTableStart(lines, i)) break;
    if (/^\s{2,}\S/.test(line)) { items.at(-1).extra.push(line.trim()); i++; continue; }
    break;
  }
  return { items, next: i };
}

function richList(items) {
  let html = '';
  const stack = [];
  let openItem = false;
  const open = (item) => {
    const tag = item.ordered ? 'ol' : 'ul';
    const start = item.ordered && item.start !== null && item.start !== 1 ? ' start="' + item.start + '"' : '';
    html += '<' + tag + start + '>';
    stack.push({ indent: item.indent, tag });
  };
  for (const item of items) {
    if (!stack.length) open(item);
    else if (item.indent >= stack.at(-1).indent + 2) open(item);
    else {
      while (stack.length > 1 && item.indent < stack.at(-1).indent - 1) {
        html += '</li></' + stack.pop().tag + '>';
        openItem = true;
      }
      const tag = item.ordered ? 'ol' : 'ul';
      if (stack.at(-1).tag !== tag) {
        if (openItem) html += '</li>';
        html += '</' + stack.pop().tag + '>';
        open(item);
        openItem = false;
      } else if (openItem) html += '</li>';
    }
    const mark = taskMark(item.task);
    html += '<li>' + (mark ? mark + ' ' : '') + [item.text, ...item.extra].join('<br>');
    openItem = true;
  }
  while (stack.length) html += '</li></' + stack.pop().tag + '>';
  return html;
}

function classicList(items) {
  const indents = [];
  return items.map((item) => {
    while (indents.length && item.indent < indents.at(-1) - 1) indents.pop();
    if (!indents.length || item.indent >= indents.at(-1) + 2) indents.push(item.indent);
    const level = indents.length - 1;
    const mark = taskMark(item.task) ?? (item.ordered ? item.start + '.' : level % 2 ? '◦' : '•');
    return ('  '.repeat(level) + mark + ' ' + [item.text, ...item.extra].join(' ')).trimEnd();
  }).join('\n');
}

/**
 * @param {'rich'|'classic'} mode
 * @param {{table?: (header: string[], rows: string[][]) => string}} hooks rich tables are converted earlier.
 */
export function convertMarkdownBlocks(text, mode, hooks = {}) {
  const lines = String(text).split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (hooks.table && isTableStart(lines, i)) {
      const header = splitRow(line);
      const rows = [];
      i += 2;
      while (i < lines.length && lines[i].includes('|') && lines[i].trim() && !isTableSep(lines[i])) { rows.push(splitRow(lines[i])); i++; }
      out.push(hooks.table(header, rows));
      continue;
    }
    if (HR.test(line)) {
      out.push(mode === 'rich' ? '<hr>' : '──────────');
      i++;
      continue;
    }
    if (isHeading(line)) {
      const heading = HEADING.exec(line);
      const level = heading[1].length;
      const body = (heading[2] ?? '').replace(/[ \t]+#+[ \t]*$/, '').trim();
      out.push(mode === 'rich' ? '<h' + level + '>' + body + '</h' + level + '>' : '<b>' + body + '</b>');
      i++;
      continue;
    }
    if (QUOTE.test(line)) {
      const quoted = [];
      while (i < lines.length && QUOTE.test(lines[i])) {
        quoted.push(lines[i].replace(/^ {0,3}>[ \t]?/, ''));
        i++;
      }
      const inner = convertMarkdownBlocks(quoted.join('\n'), mode, hooks).replace(/^\n+|\n+$/g, '');
      out.push('<blockquote>' + inner + '</blockquote>');
      continue;
    }
    if (parseItem(line)) {
      const { items, next } = collectList(lines, i);
      const list = mode === 'rich' ? richList(items) : classicList(items);
      out.push(list);
      i = next;
      continue;
    }
    out.push(line);
    i++;
  }
  return out.join('\n');
}

/** True when visible text has Markdown block structure worth a rich message. */
export function hasMarkdownBlocks(text) {
  const lines = String(text).split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^ {0,3}#{1,6}[ \t]+\S/.test(line)) return true;
    if (parseItem(line)) return true;
    if (QUOTE.test(line)) return true;
    if (isTableStart(lines, i)) return true;
  }
  return false;
}

/** Inline Markdown that Telegram HTML expresses with tags: ~~strike~~, image → alt text. */
export function convertInlineMarkdown(text) {
  return String(text)
    .replace(/~~(?=\S)([^\n]+?)(?<=\S)~~/g, '<s>$1</s>')
    .replace(/!\[([^\]\n]*)\]\(([^)\s]+)\)/g, '$1');
}
