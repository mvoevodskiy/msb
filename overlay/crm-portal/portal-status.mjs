/** Единый статус установки и стадия клиента для списка, карточки и шапки CRM.
 * Два слоя: коммерческий (portal_installations.status) и технический (installer.status Портала).
 * Правило displayStatus — одно на весь UI (docs/crm-clients-installations-scenarios.md, 3.1 и 6.5).
 * Архив — не статус, а отдельный признак archivedAt. Проверка: tests/customers.test.mjs. */

// Статусы, которые установщик всегда доводит до карточки CRM, даже поверх active.
export const INSTALLER_STICKY = new Set(['deleted', 'server_gone', 'refunded']);
// Конечные статусы: установку можно в архив (при прочих предусловиях).
export const ARCHIVABLE = new Set(['deleted', 'server_gone', 'refunded', 'revoked', 'invite_expired', 'closed', 'failed', 'new', 'no_server']);
// Лид или заказ без оплаты: сначала «Закрыть без оплаты».
export const CLOSABLE = new Set(['lead', 'awaiting_payment', 'payment_failed']);
const TECH_PROBLEM = new Set(['no_auth', 'hoster_error', 'failed', 'no_server', 'no_model', 'no_bot']);
const MANUAL_FINAL = new Set(['closed', 'revoked', 'invite_expired']);

export function displayStatus(row, at = new Date().toISOString()) {
  const tech = String(row?.installer?.status || '');
  const card = String(row?.status || '');
  if (MANUAL_FINAL.has(card)) return card;
  if (INSTALLER_STICKY.has(tech)) return tech;
  // Наш сервер выключен за просрочку или вручную (В5).
  if (tech === 'server_off' && !['refunded', 'deleted', 'server_gone'].includes(card)) return 'server_off';
  if (card === 'refunded' || card === 'deleted' || card === 'server_gone') return card;
  if (card === 'active' || card === 'ready') {
    if (TECH_PROBLEM.has(tech)) return tech;
    if (row.periodEnd && String(row.periodEnd) < at) return 'expired';
    return card;
  }
  if (tech && ['creating', 'queued', 'waiting', 'awaiting_ssh', 'awaiting_server'].includes(card) && tech !== card) return tech;
  if (!card && tech) return tech;
  return card || 'new';
}

// Стадия клиента вычисляется из его установок (3.2). Архивные установки не учитываются.
export function customerStage(customer, installations, at = new Date().toISOString()) {
  if (customer?.archivedAt) return 'archived';
  const live = installations.filter((row) => !row.archivedAt).map((row) => row.displayStatus || displayStatus(row, at));
  if (!live.length) return installations.length ? 'gone' : 'lead';
  if (live.some((s) => s === 'active' || s === 'ready' || s === 'no_auth')) return 'active';
  if (live.some((s) => s === 'expired' || s === 'server_off')) return 'debtor';
  if (live.some((s) => ['paid', 'queued', 'waiting', 'awaiting_server', 'creating', 'awaiting_bot_token', 'awaiting_admin', 'hoster_error', 'no_server', 'no_model', 'no_bot'].includes(s))) return 'installing';
  if (live.some((s) => s === 'invited' || s === 'awaiting_contact')) return 'invited';
  if (live.some((s) => CLOSABLE.has(s))) return 'lead';
  return 'gone';
}

export const STAGE_LABEL = {
  archived: 'В архиве', active: 'Активен', debtor: 'Должник', installing: 'В установке',
  invited: 'Приглашён', lead: 'Лид', gone: 'Ушёл',
};
