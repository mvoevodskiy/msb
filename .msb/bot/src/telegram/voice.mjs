/**
 * Telegram download, reply-context и прежний preview голоса.
 * Навигация: [Голос](./README.md#голос) → [STT backend](../media/README.md).
 * Прямое голосовое и пересланный ogg/opus-файл скачиваются отсюда одним getFile.
 * Telegram file failures precede STT and are safe to finish in [steering](./steer-action.mjs).
 */
import { resolveSttConfig, transcribeVoice, audioTimeoutMs } from '../media/stt.mjs';
import { buildReplyContext } from './reply-context.mjs';
import { escapeHtml } from './edit.mjs';

export function voicePreview(text) {
  let end = 300;
  if (text.length > end && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) end--;
  const preview = text.length > 300 ? text.slice(0, end) + '...' : text;
  return { html: `<blockquote>${escapeHtml(preview)}</blockquote>\n🎙 •~•~•~•~•~•~•~•~•~•~•`, plain: `${preview}\n🎙 •~•~•~•~•~•~•~•~•~•~•` };
}
export const STT_ONBOARDING = {
  text: '🎙 Голосовые пока не настроены.\n\nПодключи Deepgram — при регистрации дают $200 баланса, хватит надолго. Нажми кнопку: останется перейти на сайт и вставить ключ.',
  reply_markup: { inline_keyboard: [[{ text: '🎤 Подключить Deepgram', callback_data: 'settings:env:quick:DEEPGRAM_API_KEY' }], [{ text: 'Не сейчас', callback_data: 'whisper:skip' }]] },
};

class TelegramVoiceFileError extends Error {
  code = 'TELEGRAM_VOICE_FILE_UNAVAILABLE';
}

/** Voice note, or a forwarded ogg/opus document Telegram delivered instead of voice. */
export function voiceNoteFile(message) {
  const voice = message?.voice;
  if (voice?.file_id) return { fileId: voice.file_id, mime: voice.mime_type || 'audio/ogg', kind: 'voice' };
  const doc = message?.document;
  if (!doc?.file_id || !isVoiceContainer(doc)) return null;
  const mime = String(doc.mime_type || '').toLowerCase().split(';')[0].trim();
  return {
    fileId: doc.file_id,
    mime: mime === 'audio/opus' ? 'audio/opus' : 'audio/ogg',
    kind: 'file',
  };
}

function isVoiceContainer(doc) {
  const mime = String(doc.mime_type || '').toLowerCase().split(';')[0].trim();
  return mime === 'audio/ogg' || mime === 'audio/opus' || mime === 'application/ogg'
    || /\.(ogg|oga|opus)$/i.test(doc.file_name || '');
}

export async function recognizeVoice(ctx, botToken, signal) {
  signal.throwIfAborted();
  await resolveSttConfig(); // Fail before downloading when no STT provider is configured.
  signal.throwIfAborted();
  const note = voiceNoteFile(ctx.message);
  if (!note) throw new TelegramVoiceFileError('Не удалось получить голосовое из Telegram');
  let file;
  try { file = await ctx.api.getFile(note.fileId, signal); }
  catch {
    signal.throwIfAborted();
    throw new TelegramVoiceFileError('Не удалось получить голосовое из Telegram');
  }
  signal.throwIfAborted();
  if (!file?.file_path) throw new TelegramVoiceFileError('Не удалось скачать voice: нет пути файла');
  const timeout = audioTimeoutMs(file.file_size);
  let bytes;
  try {
    const response = await fetch(`https://api.telegram.org/file/bot${botToken}/${file.file_path}`, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
    });
    if (!response.ok) throw new TelegramVoiceFileError(`Не удалось скачать voice: HTTP ${response.status}`);
    bytes = await response.arrayBuffer();
  } catch (err) {
    signal.throwIfAborted();
    if (err instanceof TelegramVoiceFileError) throw err;
    if (err?.name === 'TimeoutError') throw new TelegramVoiceFileError(`Телеграм не ответил за ${Math.round(timeout / 1000)} с`);
    // Do not surface a transport URL containing the bot token.
    throw new TelegramVoiceFileError('Не удалось скачать voice');
  }
  signal.throwIfAborted();
  const transcript = await transcribeVoice(bytes, { signal, contentType: note.mime });
  signal.throwIfAborted();
  const context = buildReplyContext(ctx.message, ctx.me?.id);
  const caption = note.kind === 'file' ? ctx.message.caption?.trim() : '';
  return { transcript, prompt: [context, transcript, caption].filter(Boolean).join('\n\n') };
}
