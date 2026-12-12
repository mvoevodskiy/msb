/**
 * Final model text → outbound Telegram media markers stripped to a send queue.
 * Old e8A/okA/skA: [ФОТО|ФАЙЛ|…: path caption]. Caller [bot](./bot.mjs) delivers
 * text and [sendMedia](./send-media.mjs); media-only replies send files first.
 * Checks: [media-markers](../../tests/media-markers.test.mjs),
 * [attachment-only response](../../tests/outbound-media-response.test.mjs).
 */

const TYPES = {
  ФОТО: 'photo', PHOTO: 'photo',
  ФАЙЛ: 'document', FILE: 'document',
  СТИКЕР: 'sticker', STICKER: 'sticker',
  ВИДЕО: 'video', VIDEO: 'video',
  АУДИО: 'audio', AUDIO: 'audio',
  ГОЛОС: 'voice', VOICE: 'voice',
  GIF: 'animation', ANIMATION: 'animation',
};

export const PHOTO_MARKER = /\[(ФОТО|PHOTO):\s*([^\]\s]+)(?:\s+([^\]]*))?\]/gi;
const MARKER = /\[(ФОТО|ФАЙЛ|СТИКЕР|ВИДЕО|АУДИО|ГОЛОС|GIF|PHOTO|FILE|STICKER|VIDEO|AUDIO|VOICE|ANIMATION):\s*([^\]\s]+)(?:\s+([^\]]*))?\]/gi;

/** Extract media markers (old e8A). Saved reports strip only photos and preserve surrounding prose. */
export function extractMediaMarkers(text, { photosOnly = false } = {}) {
  const items = [];
  const clean = String(text ?? '').replace(photosOnly ? PHOTO_MARKER : MARKER, (_all, kind, rawPath, caption) => {
    items.push({
      type: TYPES[String(kind).toUpperCase()] || 'document',
      path: String(rawPath).trim(),
      caption: caption?.trim()?.slice(0, 1024) || undefined,
    });
    return '';
  });
  return { text: photosOnly ? clean : clean.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trimEnd(), items };
}
