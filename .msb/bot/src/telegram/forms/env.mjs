/**
 * Env name → transient value and Telegram cleanup → optional description/skip → one queued save.
 * Вход: [form dispatcher](../forms.mjs); pending и lifecycle принадлежат createBot.
 * [Контракт](../../../tests/reference/parity-forms-contract.txt),
 * [Description contract](../../../tests/reference/parity-env-description-contract.txt),
 * Shared raw value guard → [value](../../env/value.mjs), before draft/IO.
 * [handler tests](../../../tests/env-description.test.mjs).
 */
import { InlineKeyboard } from 'grammy';
import { validateEnvValue, validateEnvComment, setEnvKey } from '../../env/store.mjs';
import { pendingInputNotice } from '../pending-input.mjs';
import { escapeHtml } from '../edit.mjs';
import { protectedEnvNotice } from '../env-protection.mjs';
import { presentationSignal } from '../presentation-api.mjs';

export function envInputKeyboard({ withSkip = false } = {}) {
  const keyboard = new InlineKeyboard();
  if (withSkip) keyboard.text('Пропустить →', 'settings:env:skip-comment').row();
  return keyboard.text('✖ Отмена', 'settings:env:cancel');
}

export async function handleEnvValueInput({ kind, ctx, text, pending, chatId }) {
  const key = kind.slice(4);
  if (await refuseProtected({ key, ctx, pending, chatId })) return;
  let value;
  try { value = validateEnvValue(text, key); }
  catch (err) {
    await deleteEnvValueMessage(ctx, chatId);
    await ctx.reply(`Не сохранил: ${err.message}`);
    return;
  }
  const draft = { key, value };
  pending.advance(chatId, `env-comment:${key}`, draft);
  await deleteEnvValueMessage(ctx, chatId);
  if (pending.payload(chatId) !== draft) return;
  const prompt = await ctx.reply(`Описание для <code>${escapeHtml(key)}</code> (необязательно, видно тебе и агенту):`, {
    parse_mode: 'HTML', reply_markup: envInputKeyboard({ withSkip: true }),
  });
  if (pending.payload(chatId) === draft) draft.promptMessageId = prompt?.message_id;
  else if (prompt?.message_id) {
    try { await ctx.api.deleteMessage(chatId,prompt.message_id); } catch { /* late own prompt after cancel/replace/stop */ }
  }
}

async function deleteEnvValueMessage(ctx, chatId) {
  const messageId = ctx.message?.message_id;
  if (!messageId) return;
  await ctx.api.deleteMessage(chatId, messageId,
    presentationSignal(AbortSignal.timeout(15_000))).catch(() => {});
}

export async function handleEnvNameInput({ ctx, text, pending, chatId }) {
  // Old nF: normalize first, keep name stage on bounds errors.
  const key = text.trim().toUpperCase().replace(/[^A-Z0-9_]/g, '');
  if (key.length < 2) {
    await ctx.reply('Имя переменной должно быть минимум 2 символа (A-Z, 0-9, _). Попробуйте снова:');
    return;
  }
  if (key.length > 40) {
    await ctx.reply('Имя слишком длинное (максимум 40 символов). Попробуй короче:');
    return;
  }
  if (await refuseProtected({ key, ctx, pending, chatId })) return;
  pending.advance(chatId, `env:${key}`);
  await ctx.reply(`Ок. Пришли значение для <code>${key}</code>.`, {
    parse_mode: 'HTML', reply_markup: envInputKeyboard(),
  });
  return;
}

async function refuseProtected({ key, ctx, pending, chatId }) {
  const notice = protectedEnvNotice(key);
  if (!notice) return false;
  pending.delete(chatId);
  await ctx.reply(notice.text, { parse_mode: 'HTML', reply_markup: notice.keyboard });
  return true;
}

export async function handleEnvCommentInput({ctx,text,pending,chatId}) {
  const comment = text.trim() || undefined;
  try { validateEnvComment(comment); }
  catch (err) { await ctx.reply(`Не сохранил: ${err.message}`); return; }
  return completeEnvInput({ctx,pending,chatId,comment});
}

export async function skipEnvComment({ctx,pending,chatId}) {
  if (!pending.get(chatId)?.startsWith('env-comment:')) return;
  const notice = pendingInputNotice(pending.read(chatId), '');
  if (notice) { pending.delete(chatId); await ctx.reply(notice); return; }
  const draft = pending.payload(chatId);
  if (!draft || !draft.promptMessageId || ctx.callbackQuery?.message?.message_id !== draft.promptMessageId) return;
  return completeEnvInput({ctx,pending,chatId});
}

async function completeEnvInput({ctx,pending,chatId,comment}) {
  const draft = pending.payload(chatId);
  if (!draft || pending.get(chatId) !== `env-comment:${draft.key}`) return;
  pending.delete(chatId);
  if (draft.promptMessageId) {
    try { await ctx.api.deleteMessage(chatId,draft.promptMessageId); } catch { /* only own prompt, best effort */ }
  }
  try { await setEnvKey(draft.key,draft.value,process.env,{comment}); }
  catch (err) { await ctx.reply(`Не сохранил: ${err.message}`); return; }
  const note = comment ? `\n📝 ${escapeHtml(comment)}` : '';
  await ctx.reply(`Сохранил <code>${escapeHtml(draft.key)}</code> в .env бота. Это не проверка подключения сервиса. Для параметров запуска нужен перезапуск бота.${note}`, {parse_mode:'HTML'});
}
