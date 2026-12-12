/**
 * Ответ в теме напоминаний и идей не запускает рабочий ход.
 * Отказ стирает пункт. Любой другой ответ предлагает тему бота-источника.
 * Навигация: [createBot](../telegram/bot.mjs) → этот модуль, кнопки → [route](../telegram/routes/digest.mjs).
 */
import { InlineKeyboard } from 'grammy';
import fs from 'node:fs/promises';
import path from 'node:path';
import { botId, msbRoot } from '../paths.mjs';
import { isOwnerPrivate, messageThread, rankTopicsByActivity } from '../sessions/topic.mjs';
import { DIGEST_TOPIC_NAME, classifyReply } from './policy.mjs';
import { readBoard, updateBoard } from './store.mjs';

export async function inDigestTopic(ctx, env = process.env) {
  if (botId(env) !== 'default' || !isOwnerPrivate(ctx)) return false;
  const threadId = messageThread(ctx);
  if (threadId <= 1) return false;
  const board = await readBoard(env);
  return board.topicThreadId === threadId;
}

export async function answerDigestTurn(ctx, text, env = process.env) {
  if (botId(env) !== 'default' || !isOwnerPrivate(ctx)) return false;
  const threadId = messageThread(ctx);
  const replyToId = ctx.message?.reply_to_message?.message_id || null;
  const board = await readBoard(env);
  const inTopic = threadId > 1 && board.topicThreadId === threadId;
  const ids = targetIds(board, { threadId, replyToId, inTopic });
  if (!inTopic && !ids) return false;
  if (!ids?.length) {
    await ctx.reply('Сейчас нет открытого пункта.');
    return true;
  }
  const slots = ids.map(id => board.items.find(item => item.id === id) || null);
  if (!slots.some(Boolean)) {
    await ctx.reply('Сейчас нет открытого пункта.');
    return true;
  }
  const decision = classifyReply(text, slots.length);
  if (decision.action === 'ask') {
    const sent = await ctx.reply('Какой номер? «Не надо» без номера ничего не стирает.');
    await updateBoard(current => {
      current.ask = { ids, threadId, messageId: sent?.message_id || null };
      return current;
    }, env);
    return true;
  }
  const item = slots[decision.index];
  if (!item) {
    await ctx.reply('Этого пункта уже нет.');
    return true;
  }
  if (decision.action === 'reject') {
    await updateBoard(current => {
      current.items = current.items.filter(row => row.id !== item.id);
      if (!current.tombstones.some(row => row.fingerprint === item.fingerprint)) {
        current.tombstones.push({ fingerprint: item.fingerprint, at: Date.now() });
      }
      current.ask = null;
      return current;
    }, env);
    await ctx.reply('Стер. Этот повод больше не подниму.');
    return true;
  }
  await updateBoard(current => {
    const saved = current.items.find(row => row.id === item.id);
    if (saved) saved.ownerText = text;
    current.ask = null;
    return current;
  }, env);
  const topics = await topicsOf(item.sourceBot, env);
  const local = item.sourceBot === botId(env);
  const keyboard = new InlineKeyboard();
  for (const topic of topics) {
    keyboard.text(clip(topic.name, 28), `${local ? 'dg:o' : 'dg:x'}:${item.id}:${topic.threadId}`).row();
  }
  keyboard.text('Новая тема', `${local ? 'dg:n' : 'dg:c'}:${item.id}`);
  const where = local ? 'Эту тему' : `Бота ${item.sourceBot}`;
  await ctx.reply(`${where} открою с уже перенесённым контекстом. Исходная беседа не изменится.`, {
    reply_markup: keyboard,
  });
  return true;
}

function targetIds(board, { threadId, replyToId, inTopic }) {
  if (replyToId) {
    const asked = board.ask?.messageId === replyToId ? board.ask.ids : null;
    if (asked) return asked;
    const delivery = [...(board.deliveries || [])].reverse().find(row => row.messageId === replyToId);
    if (delivery) return delivery.ids;
    if (replyToId !== threadId) return null;
  }
  if (!inTopic) return null;
  if (board.ask?.ids?.length) return board.ask.ids;
  return [...(board.deliveries || [])].reverse()[0]?.ids || null;
}

async function topicsOf(id, env) {
  try {
    const state = JSON.parse(await fs.readFile(path.join(msbRoot(env), 'bots', id, 'state.json'), 'utf8'));
    if (!state || typeof state !== 'object' || Array.isArray(state)) return [];
    return rankTopicsByActivity(state.privateTopics)
      .filter(topic => topic.name !== DIGEST_TOPIC_NAME && !state.privateTopics?.topics?.[topic.threadId]?.digest)
      .slice(0, 8);
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
}

function clip(text, max) {
  const value = String(text || 'Тема');
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}
