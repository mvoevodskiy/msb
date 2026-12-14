/**
 * /settings → «🧾 Работа»: commit policy for the owner and an override for the active project.
 * Storage → [work settings](../../agent/work-settings.mjs); route → [settings](../routes/settings.mjs).
 */
import { InlineKeyboard } from 'grammy';
import { COMMIT_POLICIES, COMMIT_POLICY_LABELS, DEFAULT_COMMIT_POLICY, normalizeCommitPolicy, projectSettings } from '../../agent/work-settings.mjs';
import { escapeHtml } from '../edit.mjs';

export function workSettingsScreen(state = {}, { delegation, botId } = {}) {
  const owner = normalizeCommitPolicy(state.commitPolicy) || DEFAULT_COMMIT_POLICY;
  const project = state.activeProject || null;
  const override = project ? normalizeCommitPolicy(projectSettings(state, project).commitPolicy) : null;
  const lines = [
    '<b>🧾 Работа</b>',
    '',
    'Коммиты в git-проектах. Правило уходит агенту одной строкой, одинаково для любого агента и модели. Push и переписывание истории — только по прямому поручению.',
    '',
    'По умолчанию: <b>' + COMMIT_POLICY_LABELS[owner] + '</b>',
  ];
  const kb = new InlineKeyboard();
  for (const id of COMMIT_POLICIES) kb.text((id === owner ? '✓ ' : '') + COMMIT_POLICY_LABELS[id], 'settings:work:cp:' + id).row();
  if (project) {
    lines.push('Проект <code>' + escapeHtml(project) + '</code>: <b>' + (override ? COMMIT_POLICY_LABELS[override] : 'как по умолчанию') + '</b>');
    for (const id of COMMIT_POLICIES) kb.text('📁 ' + (id === override ? '✓ ' : '') + COMMIT_POLICY_LABELS[id], 'settings:work:pcp:' + id).row();
    if (override) kb.text('📁 Как по умолчанию', 'settings:work:pcp:inherit').row();
  }
  if (delegation) {
    const own = delegation.bots?.[botId];
    lines.push('', '<b>Задачи от других ботов</b>: ' + (delegation.mode === 'auto' ? 'запускать сразу' : 'спрашивать меня (кнопки)') +
      (own ? '; для этого бота — ' + (own === 'auto' ? 'сразу' : 'спрашивать') : ''));
    kb.text((delegation.mode !== 'auto' ? '✓ ' : '') + '📨 Спрашивать', 'settings:work:dlg:ask')
      .text((delegation.mode === 'auto' ? '✓ ' : '') + '📨 Сразу', 'settings:work:dlg:auto').row();
    kb.text((own === 'ask' ? '✓ ' : '') + '🤖 Этот бот: спрашивать', 'settings:work:dlgb:ask')
      .text((own === 'auto' ? '✓ ' : '') + '🤖 Этот бот: сразу', 'settings:work:dlgb:auto').row();
    if (own) kb.text('🤖 Этот бот: как у всех', 'settings:work:dlgb:inherit').row();
  }
  kb.text('« Назад', 'settings:back');
  return { text: lines.join('\n'), keyboard: kb };
}
