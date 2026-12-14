/**
 * Model final -> Telegram HTML/plan/footer; shared pure HTML length/split utilities.
 * Protects code regions in source order. Telegram-HTML fences unwrap and keep
 * raw code opaque; ordinary fenced/inline code keeps literal HTML tags.
 * Caller [bot](./bot.mjs); prepared [views](./view-delivery.mjs) use only pure exports.
 * Structured answers go through [rich delivery](./rich-message.mjs); this file keeps classic HTML.
 * Saved-prompt digests: [prompt-delivery](../autonomy/prompt-delivery.mjs).
 * Native Codex measurements: [context](../agent/context.mjs).
 * [Response checks](../../tests/response-delivery.test.mjs), [rich checks](../../tests/rich-message.test.mjs), [plan checks](../../tests/plan-handoff.test.mjs).
 */
import { isProviderSession } from '../../shared/session-starts.mjs';
import { parsePlanResponse, planKeyboard } from './plan.mjs';
import { presentationSignal } from './presentation-api.mjs';
import { convertInlineMarkdown, convertMarkdownBlocks, tableToPre } from './markdown-blocks.mjs';
import { appendRichFooter, dropInlinePhotos, loadInlinePhotos, prepareRichHtml } from './rich-message.mjs';

// Compact final delivery from the old u4/$u/editFinal contract, without its
// streaming/runtime machinery. Telemetry must be supplied by the caller.
const LIMIT = 4000;
const TAGS = new Set(['b', 'i', 'u', 's', 'code', 'pre', 'blockquote', 'a', 'tg-spoiler']);
const ENTITY = /^&(?:amp|lt|gt|quot|#\d+|#x[0-9a-f]+);/i;
const escape = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const unescape = (text) => text.replace(/&(?:amp|lt|gt|quot|#\d+|#x[0-9a-f]+);/gi, (entity) => {
  const named = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"' };
  if (named[entity.toLowerCase()] !== undefined) return named[entity.toLowerCase()];
  const hex = /^&#x/i.test(entity);
  const cp = Number.parseInt(entity.slice(hex ? 3 : 2, -1), hex ? 16 : 10);
  return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : '�';
});
const escapeText = (text) => escape(unescape(String(text)));

// The old Hu presentation rules, applied only to text outside code/pre.
function inlineNames(text) {
  return text
    .replace(/(?<![<\/\w.])(@[a-zA-Z0-9_]{2,})(?![^<]*>)/g, '<code>$1</code>')
    .replace(/(?<![<\/\w])(\b[\w.-]+\.(md|ts|js|py|json|yaml|yml|toml|txt|csv|sql|sh|html|css|xml|env|log|cjs|mjs)\b)(?![^<]*>)/gi, '<code>$1</code>');
}

function safeTag(raw) {
  const match = /^<(\/)?([a-z][\w-]*)([^>]*)>$/i.exec(raw);
  if (!match) return null;
  const name = ({ strong: 'b', em: 'i', ins: 'u', strike: 's', del: 's' })[match[2].toLowerCase()] || match[2].toLowerCase();
  if (!TAGS.has(name)) return null;
  if (match[1]) return { name, close: true, raw: `</${name}>` };
  if (name === 'a') {
    const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(match[3]);
    const url = href && unescape(href[1] ?? href[2]);
    if (!url || !/^(?:https?:|tg:|mailto:)/i.test(url) || /[\r\n\0]/.test(url)) return null;
    return { name, close: false, raw: `<a href="${escape(url).replace(/"/g, '&quot;')}">` };
  }
  return { name, close: false, raw: `<${name}>` };
}

/** True when a markdown fence holds Telegram-HTML markup, not source code. */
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

function telegramHtmlFenceEnd(text, start) {
  // A recognized HTML fence may contain Markdown source in its raw code tags.
  const markers = /```|<(pre|code)(?:\s[^>]*)?>[\s\S]*?<\/\1>/gi;
  markers.lastIndex = start;
  for (let marker; (marker = markers.exec(text));) {
    if (!marker[1]) return marker.index;
  }
}

/** Common old Markdown forms and Telegram HTML; unknown tags remain visible text. */
export function renderResponseHtml(value) {
  const input = String(value ?? '').toWellFormed();
  const saved = [];
  const hold = (value) => `\0${saved.push(value) - 1}\0`;
  // Match the outermost region first. Separate HTML/fence/inline passes can put
  // an existing placeholder inside another, losing source text on restoration.
  const protectCode = text => {
    const regions = /```([\w+-]*)\n([\s\S]*?)```|<(pre|code)(?:\s[^>]*)?>([\s\S]*?)<\/\3>|`([^`\n]+)`/dgi;
    let protectedText = '';
    let consumed = 0;
    for (let match; (match = regions.exec(text));) {
      const [, lang, fenced, name, code, inline] = match;
      protectedText += text.slice(consumed, match.index);
      if (fenced !== undefined) {
        if (isTelegramHtmlFence(lang, fenced)) {
          const [start, initialEnd] = match.indices[2];
          const end = telegramHtmlFenceEnd(text, start) ?? initialEnd;
          protectedText += protectCode(text.slice(start, end).trim());
          regions.lastIndex = end + 3;
        } else {
          protectedText += hold(`<pre><code>${escape(fenced.trimEnd())}</code></pre>`);
        }
      } else if (name) {
        const tag = name.toLowerCase();
        const inner = tag === 'pre' && /^<code(?:\s[^>]*)?>([\s\S]*?)<\/code>$/i.exec(code);
        protectedText += hold(inner ? `<pre><code>${escapeText(inner[1])}</code></pre>` : `<${tag}>${escapeText(code)}</${tag}>`);
      } else {
        protectedText += hold(`<code>${escape(inline)}</code>`);
      }
      consumed = regions.lastIndex;
    }
    return protectedText + text.slice(consumed);
  };
  let body = protectCode(input.replace(/\0/g, '�'));
  // Before escaping and tag protection, so '>' quotes are seen and generated tags are kept.
  // Markdown blocks (headings, lists, quotes, rules, tables) → classic Telegram HTML.
  body = convertMarkdownBlocks(body, 'classic', { table: tableToPre });
  body = body.replace(/<\/?[a-zA-Z][\w-]*(?:\s[^<>\n]*)?\/?>/g, (raw) => {
    const tag = safeTag(raw);
    return tag ? hold(tag.raw) : raw;
  });
  body = escapeText(body)
    .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
    .replace(/(?<!\*)\*(?!\*)(.+?)(?<!\*)\*(?!\*)/g, '<i>$1</i>')
    .replace(/(?<=\s|^)_(.+?)_(?=\s|$)/gm, '<i>$1</i>')
    .replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (raw, label, url) => {
      const tag = safeTag(`<a href="${unescape(url).replace(/"/g, '&quot;')}">`);
      return tag ? `${tag.raw}${label}</a>` : raw;
    });
  body = convertInlineMarkdown(body);
  body = body.replace(/\0(\d+)\0/g, (_all, index) => saved[Number(index)]);

  // Balance accepted markup before splitting. Bound wrapper size/depth so a long
  // link or pathological nesting cannot prevent the chunker from making progress.
  const stack = [];
  let html = '';
  for (const part of body.split(/(<\/?[a-zA-Z][\w-]*(?:\s[^<>\n]*)?\/?>)/g)) {
    if (!part) continue;
    if (!part.startsWith('<')) {
      html += stack.includes('code') || stack.includes('pre') ? part : inlineNames(part);
      continue;
    }
    const tag = safeTag(part);
    if (!tag) { html += escape(part); continue; }
    if (tag.close) {
      if (stack.at(-1) === tag.name) { stack.pop(); html += tag.raw; }
      else html += escape(part);
    } else if (stack.length < 12 && tag.raw.length < 1000 && !(tag.name === 'a' && stack.includes('a'))) {
      stack.push(tag.name); html += tag.raw;
    } else html += escape(part);
  }
  return html + stack.reverse().map((name) => `</${name}>`).join('');
}

export function formatTurnFooter({ elapsedMs, costUsd, context } = {}) {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return '';
  const parts = [`⏱ ${(elapsedMs / 1000).toFixed(1)}s`];
  if (Number.isFinite(costUsd) && costUsd >= 0.001) parts.push(`$${costUsd.toFixed(3)}`);
  const used = context?.contextTokens;
  const limit = context?.contextWindow;
  if (Number.isSafeInteger(used) && used >= 0 && Number.isSafeInteger(limit) && limit > 0) {
    const percent = Math.max(0, Math.min(100, Math.round(used / limit * 100)));
    if (percent >= 5 || isProviderSession(context.sessionId, 'codex')) {
      const dots = percent <= 20 ? '○○○' : percent <= 40 ? '●○○' : percent <= 60 ? '●●○' : '●●●';
      parts.push(`${dots} ${percent}%`);
    }
  }
  return `\n\n<blockquote>${parts.join(' · ')}</blockquote>`;
}

/** Encoded HTML -> visible UTF16 units for Telegram's after-entities text budget. */
export const visibleHtmlLength = html => unescape(String(html).replace(/<\/?[a-zA-Z][\w-]*(?:\s[^<>\n]*)?\/?>/g, '')).length;

/** Balanced pure splitter shared by final responses and readonly [views](./view-delivery.mjs). */
export function splitHtml(html, limit, {keepInlineCode = false} = {}) {
  const chunks = [];
  const stack = [];
  let chunk = '', content = false;
  const closing = () => [...stack].reverse().map((tag) => `</${tag.name}>`).join('');
  const flush = () => {
    if (!content) throw new Error('Response markup exceeds Telegram chunk capacity');
    chunks.push(chunk + closing());
    chunk = stack.map((tag) => tag.raw).join('');
    content = false;
  };
  const parts = html.split(/(<\/?[a-zA-Z][\w-]*(?:\s[^<>\n]*)?\/?>)/g);
  for (const [index, part] of parts.entries()) {
    if (!part) continue;
    const tag = part.startsWith('<') ? safeTag(part) : null;
    if (tag) {
      // UI command names must remain copyable when their whole code span fits.
      // Model responses keep the original splitting policy unless opted in.
      if (keepInlineCode && !tag.close && tag.name === 'code') {
        const end = safeTag(parts[index + 2] || '');
        if (end?.close && end.name === 'code') {
          const size = tag.raw.length + parts[index + 1].length + end.raw.length;
          const wrappers = stack.reduce((total, item) => total + item.raw.length, 0) + closing().length;
          if (content && size + wrappers <= limit && chunk.length + size + closing().length > limit) flush();
        }
      }
      const overhead = tag.close ? -tag.raw.length : `</${tag.name}>`.length;
      if (chunk.length + tag.raw.length + closing().length + overhead > limit) flush();
      chunk += tag.raw;
      if (tag.close) stack.pop(); else stack.push(tag);
      continue;
    }
    for (let index = 0; index < part.length;) {
      const entity = part[index] === '&' && ENTITY.exec(part.slice(index));
      const unit = entity ? entity[0] : String.fromCodePoint(part.codePointAt(index));
      if (chunk.length + unit.length + closing().length > limit) flush();
      chunk += unit;
      content = true;
      index += unit.length;
    }
  }
  if (content || !chunks.length) chunks.push(chunk + closing());
  return chunks;
}

function threadOptions(ctx) {
  const thread = (ctx.message || ctx.callbackQuery?.message)?.message_thread_id;
  return thread && thread !== 1 ? { message_thread_id: thread } : {};
}

function options(ctx, html = true) {
  return {
    ...(html ? { parse_mode: 'HTML' } : {}),
    ...threadOptions(ctx),
    link_preview_options: { is_disabled: true },
  };
}

async function send(ctx, html, keyboard) {
  const markup = keyboard ? { reply_markup: keyboard } : {};
  try { return await ctx.reply(html, { ...options(ctx), ...markup }); }
  catch (err) {
    if (!/parse|unsupported.*tag|entit/i.test(String(err?.description || err?.message || err))) throw err;
    return ctx.reply(unescape(html.replace(/<\/?[a-zA-Z][\w-]*(?:\s[^<>\n]*)?\/?>/g, '')), { ...options(ctx, false), ...markup });
  }
}

/**
 * Final text → Telegram: remove the thinking status, send a new response message.
 * [plan parser/keyboard](./plan.mjs) runs here, never in progress; footer + markup
 * only on the final chunk, including plain fallback. Error notices can opt out.
 * [createBot](./bot.mjs) owns cancellation; [delivery tests](../../tests/plan-handoff.test.mjs).
 */
export async function deliverTurnResponse(ctx, statusId, text, telemetry = {}, { allowPlan = true, restoreText = value => value, photos = [], cwd, env } = {}) {
  const plan = allowPlan && parsePlanResponse(text);
  const source = restoreText(plan ? plan.cleanText : text || 'Ответ не пришёл — попробуй ещё раз.');
  const footer = formatTurnFooter(telemetry);
  // The owner requested a new Telegram notification when the model completes.
  // Delete only the supplied status, never the incoming user message; a failed
  // cleanup must not prevent the answer itself from being delivered.
  if (statusId) await ctx.api.deleteMessage(ctx.chat.id, statusId, presentationSignal(AbortSignal.timeout(15_000))).catch(() => {});
  if (!plan) {
    const rich = prepareRichHtml(source);
    if (rich?.fallback) console.error(`[msb/rich] fallback: ${rich.fallback}`);
    if (rich?.html) {
      const loaded = photos.length ? await loadInlinePhotos(photos, { cwd, env }) : { media: [], failed: [] };
      let html = appendRichFooter(dropInlinePhotos(rich.html, loaded.failed.map((photo) => photo.id)), footer);
      const photosMissing = photos.length > 0 && loaded.media.length === 0;
      if (!html.replace(/<[^>]+>/g, '').trim() && !loaded.media.length) html = '';
      if (photosMissing) console.error('[msb/rich] fallback: photos');
      else if (!html) console.error('[msb/rich] fallback: empty');
      else if (Buffer.byteLength(html, 'utf8') > 32768) console.error('[msb/rich] fallback: limit');
      else {
        try {
          const payload = loaded.media.length ? { html, media: loaded.media } : { html };
          const options = { ...threadOptions(ctx), link_preview_options: { is_disabled: true } };
          if (ctx.replyWithRichMessage) await ctx.replyWithRichMessage(payload, options);
          else await ctx.api.sendRichMessage(ctx.chat.id, payload, options);
          return photos.length
            ? { method: 'rich', messages: 1, photosInMessage: loaded.media.length > 0, failedPhotos: loaded.failed }
            : { method: 'rich', messages: 1 };
        } catch (err) {
          console.error(`[msb/rich] fallback: ${err?.description || err?.message || err}`);
        }
      }
    }
  }
  const classic = photos.length ? source
    .replace(/<figure><img src="tg:\/\/photo\?id=[A-Za-z0-9_-]+">[\s\S]*?<\/figure>/gi, '')
    .replace(/<img src="tg:\/\/photo\?id=[A-Za-z0-9_-]+">/gi, '')
    .trim() : source;
  if (photos.length && !classic) {
    return {
      method: 'send', messages: 0, photosInMessage: false,
      failedPhotos: photos.map((photo) => ({ type: 'photo', path: photo.path, caption: photo.caption || undefined })),
    };
  }
  const body = renderResponseHtml(classic);
  const complete = body + footer;
  if (complete.length <= LIMIT && !plan) {
    await send(ctx, complete);
    return { method: 'send', messages: 1 };
  }
  const chunks = splitHtml(body, LIMIT - footer.length);
  for (let i = 0; i < chunks.length; i++) {
    const last = i === chunks.length - 1;
    await send(ctx, chunks[i] + (last ? footer : ''), last && plan ? planKeyboard(plan.pattern) : undefined);
  }
  return { method: 'send', messages: chunks.length };
}
