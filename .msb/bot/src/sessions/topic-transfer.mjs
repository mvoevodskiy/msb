/**
 * Private-topic transfer state. The [Telegram menu](../telegram/topic-transfer-menu.mjs)
 * saves reviewed previews; the [turn](../agent/turn.mjs) claims delivery and
 * records the checkpoint with the verified native session result.
 * [Checks](../../tests/private-topic-transfer.test.mjs).
 */
import { randomUUID } from 'node:crypto';
import { privateTopicBinding, privateTopicEntry, topicProviderLabel } from './private-topic.mjs';

const PREVIEW_LIMIT = 3200;
const HISTORY_LIMIT = 48;
const active = new Set(['approved', 'ready', 'sending']);
const trim = (text, length) => String(text || '').slice(0, length).replace(/[\uD800-\uDBFF]$/, '');
const familyOf = (id, row) => row.familyId || String(id);

export function recordTopicTurn(row, turn, input, output) {
  if (!turn.sessionId) row.historyStart = row.revision - 1;
  input = String(input || '');
  output = String(output || '');
  const excerpt = { revision: row.revision, input: trim(input, 1400), output: trim(output, 2200) };
  if (excerpt.input.length < input.length || excerpt.output.length < output.length) excerpt.clipped = true;
  row.recentTurns = [...(row.recentTurns || []), excerpt].slice(-HISTORY_LIMIT);
}

function snapshot(state, address) {
  const entry = privateTopicEntry(state, address);
  const binding = privateTopicBinding(state, entry);
  return binding && { entry, binding, version: {
    threadId: entry.id, providerId: binding.providerId, sessionId: binding.sessionId || null,
    generation: entry.row.generation || 0, revision: entry.row.revision || 0,
  } };
}

function current(state, chatId, version, checkRevision = false) {
  const source = snapshot(state, {chatId, threadId: version.threadId});
  if (!source) return null;
  const now = source.version;
  return now.providerId === version.providerId && now.sessionId === version.sessionId &&
    now.generation === version.generation && (!checkRevision || now.revision === version.revision) ? source : null;
}

function related(state, chatId, family, provider) {
  const profile = state.privateTopics;
  for (const [id,row] of Object.entries(profile?.topics || {})) {
    if (familyOf(id,row) !== family) continue;
    const topic = snapshot(state, {chatId, threadId: Number(id)});
    if (topic?.binding.providerId === provider) return topic;
  }
  return null;
}

function uniqueTitle(profile, name, destination) {
  const label = trim(topicProviderLabel(destination.providerId,destination.model), 48);
  const names = new Set(Object.values(profile.topics).map(row => row.name.toLowerCase()));
  for (let n = 1; ; n++) {
    const suffix = ' · ' + label + (n > 1 ? ' (' + n + ')' : '');
    const title = trim(name, 128 - suffix.length) + suffix;
    if (!names.has(title.toLowerCase())) return title;
  }
}

export function findTopicTransfer(profile, id) {
  return Object.values(profile?.transfers || {}).find(transfer => transfer.id === id);
}

export function topicTransferChoice(state, address, choice) {
  const source = snapshot(state, address);
  if (!source?.version.sessionId || !choice || source.binding.providerId === choice.providerId) return null;
  const family = familyOf(source.entry.id,source.entry.row);
  const destination = related(state,address.chatId,family,choice.providerId);
  return { source, family, target: destination, choice };
}

export function planTopicTransfer(state, address, choice) {
  const route = topicTransferChoice(state,address,choice);
  if (!route) return { status: 'unavailable' };
  const { source, family, target } = route;
  if (target && target.binding.project !== source.binding.project) return { status: 'project' };
  const { profile, row } = source.entry;
  const sourceVersion = source.version;
  const key = sourceVersion.threadId + ':' + choice.providerId;
  const previous = profile.transfers?.[key];
  if (previous && active.has(previous.phase)) return { status: 'existing', transfer: previous };
  const dest = { providerId: choice.providerId, project: source.binding.project ?? null,
    ...(choice.model ? {model: choice.model} : {}), ...(choice.endpoint ? {endpoint:choice.endpoint} : {}) };
  const checkpoint = previous?.checkpoint;
  const validCheckpoint = target && checkpoint && current(state,address.chatId,checkpoint.target) &&
    current(state,address.chatId,checkpoint.source) && checkpoint.target.threadId === target.entry.id;
  if (validCheckpoint && checkpoint.source.revision === sourceVersion.revision) {
    return { status: 'up_to_date', targetId: target.entry.id };
  }
  const sameModel = target || (previous?.choice.model === choice.model && previous?.choice.endpoint === choice.endpoint);
  if (previous?.phase === 'preview' && sameModel && current(state,address.chatId,previous.source,true) &&
      ((!target && !previous.target) || (target && previous.target && current(state,address.chatId,previous.target)))) {
    return { status: 'existing', transfer: previous };
  }
  const after = validCheckpoint ? checkpoint.source.revision : row.historyStart;
  const recent = (row.recentTurns || []).filter(turn => turn.revision > (after ?? 0));
  const hasHistoricalTurns = after === undefined;
  const firstMissing = after !== undefined && sourceVersion.revision > after && recent[0]?.revision !== after + 1;
  // The old provider still owns all native history. The reviewed preview includes
  // at most the selected delta when a directional checkpoint already exists.
  const boundary = firstMissing && checkpoint?.boundary;
  if (firstMissing && !boundary) return { status: 'history_gap' };
  const sampleSize = Math.floor(28000 / Math.max(1, recent.length) / 2);
  const excerpts = recent.map(turn => 'Запрос: ' + trim(turn.input,sampleSize) +
    '\nРезультат: ' + trim(turn.output,sampleSize)).join('\n\n');
  const summarized = !hasHistoricalTurns && !firstMissing && recent.length && !recent.some(turn => turn.clipped) &&
    excerpts.length <= PREVIEW_LIMIT ? excerpts : null;
  const title = target ? target.entry.row.name : uniqueTitle(profile,profile.topics[family]?.name || row.name,dest);
  const transfer = { id: randomUUID(), key, phase: 'preview', source: sourceVersion, choice: dest, family, title,
    ...(target ? {target:target.version} : {}), ...(validCheckpoint ? {checkpoint} : {}),
    ...(recent.at(-1)?.input ? {boundary:recent.at(-1).input.slice(0,240)} : {}) };
  if (!summarized) transfer.boundary = 'Точка переноса ' + transfer.id;
  return { status: 'preview', transfer, summarized, excerpts, hasHistoricalTurns, boundary };
}

export function saveTopicPreview(state, chatId, transfer, text) {
  const source = current(state,chatId,transfer.source,true);
  const old = source?.entry.profile.transfers?.[transfer.key];
  if (!source || (old && active.has(old.phase))) return false;
  const summary = typeof text === 'string' ? text.trim() : '';
  if (!summary || summary.length > PREVIEW_LIMIT) return false;
  (source.entry.profile.transfers ||= {})[transfer.key] = { ...transfer, summary };
  return true;
}

export function approveTopicTransfer(state, chatId, id, choice) {
  const transfer = findTopicTransfer(state.privateTopics,id);
  if (!transfer || transfer.phase !== 'preview' || !choice || choice.providerId !== transfer.choice.providerId) return null;
  const source = current(state,chatId,transfer.source,true);
  const target = related(state,chatId,transfer.family,transfer.choice.providerId);
  if (!source || (transfer.target && (!target || !current(state,chatId,transfer.target))) ||
      (!target && (choice.model !== transfer.choice.model || choice.endpoint !== transfer.choice.endpoint))) return null;
  transfer.phase = 'approved';
  return transfer;
}

export function topicTransferDestination(state, chatId, transfer) {
  return related(state,chatId,transfer.family,transfer.choice.providerId);
}

export function bindTopicTransfer(state, chatId, transfer) {
  const dest = topicTransferDestination(state,chatId,transfer);
  if (!dest || dest.binding.project !== transfer.choice.project ||
      (transfer.target && !current(state,chatId,transfer.target))) return false;
  const competing = pendingTopicTransfer(dest.entry.profile,dest.entry.id,dest.version);
  if (competing && competing.id !== transfer.id) return false;
  transfer.target = dest.version;
  transfer.title = dest.entry.row.name;
  transfer.phase = 'ready';
  return true;
}

export function pendingTopicTransfer(profile, id, version) {
  return Object.values(profile.transfers || {}).find(transfer =>
    ['ready','sending'].includes(transfer.phase) && transfer.target?.threadId === id &&
    (!version || (transfer.target.generation === version.generation &&
      transfer.target.sessionId === version.sessionId && transfer.target.providerId === version.providerId)));
}

export function claimTopicTransfer(state, turn) {
  const target = current(state,turn.chatId,{...turn, sessionId:turn.sessionId || null});
  if (!target || target.entry.row.pendingTopicTurn !== turn.token) return { stale: true };
  const transfer = pendingTopicTransfer(target.entry.profile,turn.threadId,target.version);
  if (!transfer) return {};
  if (transfer.phase === 'sending') return { uncertain: true };
  transfer.phase = 'sending';
  transfer.attempt = turn.token;
  return { transfer };
}

export function finishTopicTransfer(state, turn, transfer, action) {
  const saved = findTopicTransfer(state.privateTopics,transfer.id);
  if (saved?.phase !== 'sending' || saved.attempt !== turn.token) return false;
  if (action === 'retry') {
    saved.phase = 'ready';
    delete saved.attempt;
    return true;
  }
  const target = snapshot(state, {chatId:turn.chatId, threadId:turn.threadId});
  if (!target?.version.sessionId || target.version.generation !== turn.generation) return false;
  saved.target = target.version;
  saved.checkpoint = {source:saved.source,target:saved.target,...(saved.boundary ? {boundary:saved.boundary} : {})};
  saved.phase = 'delivered';
  delete saved.attempt;
  delete saved.summary;
  return true;
}

export function resolveTopicTransfer(state, chatId, id, action) {
  const transfer = findTopicTransfer(state.privateTopics,id);
  if (transfer?.phase !== 'sending' || !current(state,chatId,transfer.target)) return false;
  return finishTopicTransfer(state, {chatId,...transfer.target,token:transfer.attempt},transfer,action);
}

export function cancelTopicTransfer(state, chatId, id) {
  const transfer = findTopicTransfer(state.privateTopics,id);
  if (!transfer || !['preview','ready'].includes(transfer.phase) || state.privateTopics.chatId !== chatId) return false;
  transfer.phase = 'cancelled';
  delete transfer.summary;
  return true;
}
