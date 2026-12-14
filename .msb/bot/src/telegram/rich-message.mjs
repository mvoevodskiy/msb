/**
 * Structured final answer → Telegram Rich HTML (Bot API 10.1).
 * Short classic markup stays on [response](./response.mjs) sendMessage.
 * Callers: [deliverTurnResponse](./response.mjs), [saved-prompt delivery](../autonomy/prompt-delivery.mjs).
 * [ФОТО:] / [PHOTO:] stay inside the message, up to [PHOTO_LIMIT].
 * Other markers stay a later queue: [media-markers](./media-markers.mjs).
 * Local bytes: [loadOutboundPhoto](./send-media.mjs).
 * Checks: [rich-message](../../tests/rich-message.test.mjs).
 */
import { convertInlineMarkdown, convertMarkdownBlocks, hasMarkdownBlocks } from './markdown-blocks.mjs';
import { PHOTO_MARKER } from './media-markers.mjs';
import { loadOutboundPhoto } from './send-media.mjs';
const RICH_LIMIT = 32768;
export const PHOTO_LIMIT = 50;
const RICH_OPEN = /<(h[1-6]|table|thead|tbody|tfoot|tr|th|td|ul|ol|li|details|summary|hr|p|footer|tg-collage|tg-slideshow|tg-math-block|img|tg-photo|video|audio|tg-document|figure)\b/i;
const ALLOW = new Set([
  'b', 'strong', 'i', 'em', 'u', 'ins', 's', 'strike', 'del', 'code', 'tg-spoiler', 'a',
  'mark', 'sub', 'sup', 'tg-emoji', 'tg-time', 'tg-math', 'br',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'pre', 'blockquote', 'ul', 'ol', 'li',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'hr', 'details', 'summary', 'footer',
  'img', 'tg-document', 'video', 'audio', 'figure', 'figcaption', 'tg-collage', 'tg-slideshow',
  'tg-math-block', 'tg-photo',
]);
const VOID = new Set(['br', 'hr', 'img']);
const SEP = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;

const escape = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const unescape = (text) => String(text).replace(/&(?:amp|lt|gt|quot|#\d+|#x[0-9a-f]+);/gi, (entity) => {
  const named = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"' };
  if (named[entity.toLowerCase()] !== undefined) return named[entity.toLowerCase()];
  const hex = /^&#x/i.test(entity);
  const cp = Number.parseInt(entity.slice(hex ? 3 : 2, -1), hex ? 16 : 10);
  return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : '�';
});
const escapeText = (text) => escape(unescape(text));
const escapeAttr = (text) => escape(text).replace(/"/g, '&quot;');

class RichLimit extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

function inlineNames(text) {
  return text
    .replace(/(?<![<\/\w.])(@[a-zA-Z0-9_]{2,})(?![^<]*>)/g, '<code>$1</code>')
    .replace(/(?<![<\/\w])(\b[\w.-]+\.(md|ts|js|py|json|yaml|yml|toml|txt|csv|sql|sh|html|css|xml|env|log|cjs|mjs)\b)(?![^<]*>)/gi, '<code>$1</code>');
}

function isTelegramHtmlFence(lang, inner) {
  const language = String(lang || '').toLowerCase();
  const trimmed = String(inner || '').trim();
  if (!trimmed) return false;
  const first = trimmed.split(/\n/).find((line) => line.trim()) || '';
  if (language === 'html') {
    return /<(?:b|i|u|s|code|pre|blockquote|a|tg-spoiler)\b/i.test(trimmed)
      || /^(?:🟢|🔴)/.test(first.trimStart());
  }
  if (language) return false;
  return /^\s*(?:<(?:b|i)\b|🟢|🔴)/.test(first);
}

function shouldUnwrap(lang, inner) {
  if (isTelegramHtmlFence(lang, inner)) return true;
  return String(lang || '').toLowerCase() === 'html' && RICH_OPEN.test(inner);
}

function telegramHtmlFenceEnd(text, start) {
  const markers = /```|<(pre|code)(?:\s[^>]*)?>[\s\S]*?<\/\1>/gi;
  markers.lastIndex = start;
  for (let marker; (marker = markers.exec(text));) {
    if (!marker[1]) return marker.index;
  }
}

function walk(text, emit) {
  const regions = /```([\w+-]*)\n([\s\S]*?)```|<(pre|code)(?:\s[^>]*)?>([\s\S]*?)<\/\3>|`([^`\n]+)`/dgi;
  let out = '';
  let consumed = 0;
  for (let match; (match = regions.exec(text));) {
    const [, lang, fenced, name, code, inline] = match;
    out += emit.plain(text.slice(consumed, match.index));
    if (fenced !== undefined) {
      if (shouldUnwrap(lang, fenced)) {
        const [start, initialEnd] = match.indices[2];
        const end = telegramHtmlFenceEnd(text, start) ?? initialEnd;
        out += walk(text.slice(start, end).trim(), emit);
        regions.lastIndex = end + 3;
      } else out += emit.fence(fenced);
    } else if (name) {
      const tag = name.toLowerCase();
      const inner = tag === 'pre' && /^<code(?:\s[^>]*)?>([\s\S]*?)<\/code>$/i.exec(code);
      out += emit.tagcode(tag, inner ? inner[1] : code, Boolean(inner));
    } else out += emit.inline(inline);
    consumed = regions.lastIndex;
  }
  return out + emit.plain(text.slice(consumed));
}

function isSeparator(line) {
  return line.includes('|') && SEP.test(line);
}

function hasGfmTable(text) {
  const lines = text.split('\n');
  for (let i = 1; i < lines.length; i++) {
    if (isSeparator(lines[i]) && lines[i - 1].includes('|') && !isSeparator(lines[i - 1])) return true;
  }
  return false;
}

function isRichCandidate(text) {
  const visible = walk(text, { plain: (value) => value, fence: () => ' ', tagcode: () => ' ', inline: () => ' ' });
  return RICH_OPEN.test(visible) || hasGfmTable(visible) || hasMarkdownBlocks(visible);
}

function splitRow(line) {
  let source = line.trim();
  if (source.startsWith('|')) source = source.slice(1);
  if (source.endsWith('|')) source = source.slice(0, -1);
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

function convertGfmTables(text) {
  const lines = text.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (i + 1 < lines.length && lines[i].includes('|') && !isSeparator(lines[i]) && isSeparator(lines[i + 1])) {
      const header = splitRow(lines[i]);
      const rows = [];
      i += 2;
      while (i < lines.length && lines[i].includes('|') && !isSeparator(lines[i])) {
        rows.push(splitRow(lines[i]));
        i++;
      }
      i--;
      if (header.length > 20 || rows.some((row) => row.length > 20)) throw new RichLimit('columns');
      const head = `<thead><tr>${header.map((cell) => `<th>${cell}</th>`).join('')}</tr></thead>`;
      const body = rows.length
        ? `<tbody>${rows.map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join('')}</tr>`).join('')}</tbody>`
        : '';
      out.push(`<table>${head}${body}</table>`);
      continue;
    }
    out.push(lines[i]);
  }
  return out.join('\n');
}

function attr(raw, name) {
  const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(raw);
  return match ? unescape(match[1] ?? match[2] ?? match[3] ?? '') : '';
}

function sanitizeTag(raw) {
  const match = /^<(\/)?([a-z][\w-]*)([^>]*)>$/i.exec(raw);
  if (!match) return null;
  const name = match[2].toLowerCase();
  if (!ALLOW.has(name)) return null;
  if (match[1]) return { name, close: true, raw: `</${name}>` };
  if (name === 'img' || name === 'tg-photo') {
    const src = attr(match[3], 'src');
    if (!src || !/^(?:https?:|tg:)/i.test(src) || /[\r\n\0]/.test(src)) return null;
    const alt = attr(match[3], 'alt');
    return { name: 'img', void: true, raw: `<img src="${escapeAttr(src)}"${alt ? ` alt="${escapeAttr(alt)}"` : ''}>` };
  }
  if (VOID.has(name)) return { name, void: true, raw: `<${name}>` };
  if (name === 'a') {
    const href = attr(match[3], 'href');
    const anchor = attr(match[3], 'name');
    if (href) {
      if (!/^(?:https?:|tg:|mailto:)/i.test(href) || /[\r\n\0]/.test(href)) return null;
      return { name, close: false, raw: `<a href="${escapeAttr(href)}">` };
    }
    if (anchor && /^[\w.-]+$/.test(anchor)) return { name, close: false, raw: `<a name="${escapeAttr(anchor)}">` };
    return null;
  }
  if (name === 'blockquote' && /\bexpandable\b/i.test(match[3])) return { name, close: false, raw: '<blockquote expandable>' };
  if (name === 'details' && /\bopen\b/i.test(match[3])) return { name, close: false, raw: '<details open>' };
  if (name === 'tg-emoji') {
    const id = attr(match[3], 'emoji-id');
    if (!/^\d{1,32}$/.test(id)) return null;
    return { name, close: false, raw: `<tg-emoji emoji-id="${id}">` };
  }
  if (name === 'tg-time') {
    const unix = attr(match[3], 'unix');
    if (!/^\d{1,16}$/.test(unix)) return null;
    const format = attr(match[3], 'format');
    const fmt = /^[A-Za-z]{1,8}$/.test(format) ? ` format="${format}"` : '';
    return { name, close: false, raw: `<tg-time unix="${unix}"${fmt}>` };
  }
  if (name === 'ol') {
    const start = Number(attr(match[3], 'start'));
    return { name, close: false, raw: Number.isInteger(start) && start > 1 && start < 1e6 ? '<ol start="' + start + '">' : '<ol>' };
  }
  if (name === 'th' || name === 'td') {
    const span = ['colspan', 'rowspan'].map((key) => {
      const value = Number(attr(match[3], key));
      return Number.isInteger(value) && value >= 1 && value <= 20 ? ` ${key}="${value}"` : '';
    }).join('');
    return { name, close: false, raw: `<${name}${span}>` };
  }
  return { name, close: false, raw: `<${name}>` };
}

function stripDangerous(text) {
  return text
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|iframe|object|embed)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<(script|style|iframe|object|embed)\b[^>]*\/?>/gi, '');
}

function balance(body) {
  const stack = [];
  let html = '';
  for (const part of body.split(/(<\/?[a-zA-Z][\w-]*(?:\s[^<>\n]*)?\/?>)/g)) {
    if (!part) continue;
    if (!part.startsWith('<')) {
      html += stack.includes('code') || stack.includes('pre') ? part : inlineNames(part);
      continue;
    }
    const tag = sanitizeTag(part);
    if (!tag) { html += escape(part); continue; }
    if (tag.void) { html += tag.raw; continue; }
    if (tag.close) {
      if (stack.at(-1) === tag.name) { stack.pop(); html += tag.raw; }
      else html += escape(part);
    } else if (stack.length < 16 && tag.raw.length < 1000 && !(tag.name === 'a' && stack.includes('a'))) {
      stack.push(tag.name);
      html += tag.raw;
    } else html += escape(part);
  }
  return html + stack.reverse().map((name) => `</${name}>`).join('');
}

function tableTooWide(html) {
  for (const row of html.split(/<tr\b[^>]*>/i).slice(1)) {
    const end = row.search(/<\/tr>/i);
    const cells = (end >= 0 ? row.slice(0, end) : row).match(/<t[hd]\b/gi);
    if (cells && cells.length > 20) return true;
  }
  return false;
}

function renderRich(input) {
  const saved = [];
  const hold = (value) => `\0${saved.push(value) - 1}\0`;
  let body = walk(input, {
    plain: (value) => value,
    fence: (fenced) => hold(`<pre><code>${escape(String(fenced).trimEnd())}</code></pre>`),
    tagcode: (tag, code, wrapped) => hold(wrapped
      ? `<pre><code>${escapeText(code)}</code></pre>`
      : `<${tag}>${escapeText(code)}</${tag}>`),
    inline: (code) => hold(`<code>${escape(code)}</code>`),
  });
  body = convertGfmTables(stripDangerous(body));
  body = convertMarkdownBlocks(body, 'rich');
  body = body.replace(/<\/?[a-zA-Z][\w-]*(?:\s[^<>\n]*)?\/?>/g, (raw) => {
    const tag = sanitizeTag(raw);
    return tag ? hold(tag.raw) : raw;
  });
  body = escapeText(body)
    .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
    .replace(/(?<!\*)\*(?!\*)(.+?)(?<!\*)\*(?!\*)/g, '<i>$1</i>')
    .replace(/(?<=\s|^)_(.+?)_(?=\s|$)/gm, '<i>$1</i>')
    .replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (raw, label, url) => {
      const tag = sanitizeTag(`<a href="${unescape(url).replace(/"/g, '&quot;')}">`);
      return tag ? `${tag.raw}${label}</a>` : raw;
    });
  body = convertInlineMarkdown(body);
  body = body.replace(/\0(\d+)\0/g, (_all, index) => saved[Number(index)]);
  return balance(body);
}

/**
 * Replace photo markers with <img src="tg://photo?id=pN"> in place.
 * Markers past PHOTO_LIMIT stay in the text for the separate queue.
 */
export function liftInlinePhotos(text, { limit = PHOTO_LIMIT } = {}) {
  const photos = [];
  let overflow = 0;
  const next = String(text ?? '').replace(PHOTO_MARKER, (all, _kind, rawPath, caption) => {
    if (photos.length >= limit) { overflow++; return all; }
    const id = `p${photos.length}`;
    const cap = caption?.trim()?.slice(0, 1024) || '';
    photos.push({ id, path: String(rawPath).trim(), caption: cap });
    const img = `<img src="tg://photo?id=${id}">`;
    return cap ? `<figure>${img}<figcaption>${escape(cap)}</figcaption></figure>` : img;
  });
  return { text: next, photos, overflow };
}

/** Drop image tags whose files could not be attached. */
export function dropInlinePhotos(html, ids) {
  let next = String(html ?? '');
  for (const id of ids) {
    const src = `tg://photo\\?id=${id}`;
    next = next.replace(new RegExp(`<figure><img src="${src}">[\\s\\S]*?</figure>`, 'gi'), '');
    next = next.replace(new RegExp(`<img src="${src}">`, 'gi'), '');
  }
  return next;
}

/** Read photo files in marker order. A bad path is returned, not thrown. */
export async function loadInlinePhotos(photos, { cwd, env } = {}) {
  const media = [];
  const failed = [];
  for (const photo of photos || []) {
    try {
      media.push({
        id: photo.id,
        media: { type: 'photo', media: await loadOutboundPhoto(photo.path, { cwd, env }) },
      });
    } catch (err) {
      console.error(`[msb/rich] photo ${photo.path}: ${err.message}`);
      failed.push({ id: photo.id, type: 'photo', path: photo.path, caption: photo.caption || undefined });
    }
  }
  return { media, failed };
}

/** null — classic answer. {html} — sendRichMessage. {fallback} — over a Rich limit. */
export function prepareRichHtml(value) {
  const input = String(value ?? '').toWellFormed().replace(/\0/g, '�');
  if (!isRichCandidate(input)) return null;
  try {
    const html = renderRich(input);
    if (!html.trim()) return { fallback: 'empty' };
    if (tableTooWide(html)) return { fallback: 'columns' };
    if ((html.match(/<(?:img|video|audio|tg-document)\b/gi) || []).length > 50) return { fallback: 'media' };
    if (Buffer.byteLength(html, 'utf8') > RICH_LIMIT) return { fallback: 'limit' };
    return { html };
  } catch (err) {
    if (err instanceof RichLimit) return { fallback: err.reason };
    throw err;
  }
}

/** Footer stays a trailing paragraph, outside the table or list. */
export function appendRichFooter(html, footer) {
  const plain = String(footer || '').replace(/<\/?[a-zA-Z][\w-]*(?:\s[^<>\n]*)?\/?>/g, '').trim();
  return plain ? `${html}\n<p>${escape(plain)}</p>` : html;
}
