/**
 * The ordered migrations of this release. Each one is idempotent and backs up what it
 * changes ([runner](./runner.mjs)). Judgement calls (role descriptions, memory tags)
 * are never guessed: the migration leaves a template and tells the owner once.
 * Append new entries with the next number; never renumber or edit applied ones.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadState, updateState, NO_STATE_WRITE } from '../state.mjs';
import { statePath, workspaceDir } from '../paths.mjs';
import { projectLocations } from '../projects/paths.mjs';
import { loadStore, setSelectedModel, storePath } from '../providers/store.mjs';
import { isClaudeModelAlias } from '../providers/codex-native.mjs';
import { equivalentModel, listLiveModels, modelBase, resolveTurnModel } from '../providers/model-select.mjs';
import { PROVIDER_MODELS, providerTitle } from '../providers/models-catalog.mjs';
import { normalizeCommitPolicy } from '../agent/work-settings.mjs';
import { STOCK_SOULS, WORKSPACE_DEFAULTS, bootstrapWorkspaceReady } from '../agent/bootstrap-workspace.mjs';
import { LEDGER_FILE } from '../agent/context-ledger.mjs';
import { ensureRoleFile, listTeamBots, readRole, roleFile, ROLE_TEMPLATE } from '../bots/team.mjs';
import { delegationDir } from '../bots/delegation.mjs';
import { createHash } from 'node:crypto';

export const SEED_SOUL = fileURLToPath(new URL('../../shared/seed/SOUL.md', import.meta.url));

const sha256 = text => createHash('sha256').update(text).digest('hex');

export const MIGRATIONS = [
  {
    id: '0001-topic-sessions', scope: 'bot', title: 'сессии тем по агентам',
    async run(ctx) {
      // Old rows (one sessionId + providerId) stay valid as the active pointer; drop malformed per-agent records.
      const { state } = await loadState(ctx.env);
      const rows = Object.values(state.privateTopics?.topics || {});
      const broken = rows.filter(row => row && row.nativeSessions !== undefined &&
        (typeof row.nativeSessions !== 'object' || Object.values(row.nativeSessions).some(v => !v?.sessionId)));
      if (!broken.length) return 'topics: ' + rows.length + ', format ok';
      ctx.note('clean ' + broken.length + ' topic rows');
      if (ctx.dryRun) return;
      await ctx.backup(statePath(ctx.env));
      await updateState(current => {
        for (const row of Object.values(current.privateTopics?.topics || {})) {
          if (!row || row.nativeSessions === undefined) continue;
          const clean = typeof row.nativeSessions === 'object' ? Object.fromEntries(Object.entries(row.nativeSessions).filter(([, v]) => v?.sessionId)) : {};
          if (Object.keys(clean).length) row.nativeSessions = clean; else delete row.nativeSessions;
        }
        return current;
      }, ctx.env);
      return 'cleaned ' + broken.length;
    },
  },
  {
    id: '0002-commit-policy-default', scope: 'bot', title: 'политика коммитов',
    async run(ctx) {
      const { state } = await loadState(ctx.env);
      if (normalizeCommitPolicy(state.commitPolicy)) return 'kept ' + state.commitPolicy;
      ctx.note('commitPolicy = on-request');
      if (ctx.dryRun) return;
      await ctx.backup(statePath(ctx.env));
      await updateState(current => {
        if (normalizeCommitPolicy(current.commitPolicy)) return NO_STATE_WRITE;
        current.commitPolicy = 'on-request';
        return current;
      }, ctx.env);
      return 'on-request';
    },
  },
  {
    id: '0003-delegation-approval-default', scope: 'root', title: 'одобрение переданных задач',
    async run(ctx) {
      const file = path.join(delegationDir(ctx.env), 'settings.json');
      if (await ctx.exists(file)) return 'kept';
      await ctx.write(file, JSON.stringify({ mode: 'ask', bots: {} }, null, 2) + '\n', 'mode ask');
      return 'ask';
    },
  },
  {
    id: '0004-explicit-model', scope: 'bot', title: 'явная модель агента',
    async run(ctx) {
      const list = ctx.listModels || listLiveModels;
      const store = await loadStore(ctx.env);
      const providerId = store.active;
      if (!providerId || ['claude', 'codex', 'openai'].includes(providerId)) return 'not needed for ' + (providerId || 'none');
      const saved = typeof store.models?.[providerId] === 'string' ? store.models[providerId].trim() : '';
      const available = await list(providerId, { env: ctx.env }).catch(() => null);
      const listed = id => !available || available.includes(id) || available.some(a => modelBase(a) === modelBase(id));
      if (saved && (available?.includes(saved) || !isClaudeModelAlias(saved)) && listed(saved)) return 'kept ' + saved;
      const title = providerTitle(providerId);
      if (!available) {
        ctx.notify('ℹ️ Для ' + title + ' не задана модель, а список моделей агента сейчас недоступен. Выбери модель: /settings → «🧠 Модель».');
        return 'no listing';
      }
      const { state } = await loadState(ctx.env);
      const effort = store.efforts?.[providerId] || state.ccEffort || state.effort || null;
      const wanted = saved || state.ccModel || state.model || 'opus';
      const pick = equivalentModel(available, wanted, effort) ||
        resolveTurnModel({ preferred: PROVIDER_MODELS[providerId]?.[0]?.id, available }).model;
      if (!pick) {
        ctx.notify('ℹ️ Для ' + title + ' не нашёл подходящую модель. Выбери её: /settings → «🧠 Модель».');
        return 'none';
      }
      ctx.note(providerId + ' model ' + (saved || '(default)') + ' → ' + pick);
      if (!ctx.dryRun) {
        await ctx.backup(storePath(ctx.env));
        await setSelectedModel(providerId, pick, ctx.env);
      }
      ctx.notify('🧠 ' + title + ': модель теперь задана явно — <b>' + pick + '</b> (было: ' + (saved || 'модель агента по умолчанию') +
        '). Сменить или задать запасные: /settings → «🧠 Модель».');
      return pick;
    },
  },
  {
    id: '0005-soul-stock-refresh', scope: 'root', title: 'обновление стандартного SOUL.md',
    async run(ctx) {
      const file = path.join(workspaceDir(ctx.env), 'SOUL.md');
      let text;
      try { text = await fs.readFile(file, 'utf8'); } catch { return 'no SOUL.md'; }
      const current = STOCK_SOULS.at(-1);
      const digest = sha256(text);
      if (digest === current.sha256) return 'current';
      if (!STOCK_SOULS.some(seed => seed.sha256 === digest)) return 'owner-edited, kept';
      const seed = await fs.readFile(SEED_SOUL, 'utf8');
      if (sha256(seed) !== current.sha256) throw new Error('shipped seed SOUL does not match its fingerprint');
      await ctx.write(file, seed, 'stock SOUL → current stock');
      return 'refreshed';
    },
  },
  {
    id: '0006-role-file', scope: 'bot', title: 'файл роли бота',
    async run(ctx) {
      const file = roleFile(ctx.botId, ctx.env);
      if (!await ctx.exists(file)) {
        ctx.note('create ' + file);
        if (!ctx.dryRun) await ensureRoleFile(ctx.env);
      }
      const text = ctx.dryRun ? '' : await readRole(ctx.botId, ctx.env);
      if (ctx.dryRun || text === ROLE_TEMPLATE.trim()) {
        const team = await listTeamBots(ctx.env).catch(() => []);
        ctx.notify(['📝 Опиши роль этого бота в <code>' + file + '</code>: строки «Имя:» и «Зона ответственности:».',
          team.length > 1 ? 'По ним остальные боты сами решают, кому передать задачу. В общей MEMORY.md пометь разделы, нужные только одному боту или проекту: [бот: id] или [проект: имя].' : '',
        ].filter(Boolean).join('\n'));
      }
      return 'ok';
    },
  },
  {
    id: '0007-preferences-file', scope: 'root', title: 'PREFERENCES.md',
    async run(ctx) {
      const workspace = workspaceDir(ctx.env);
      const file = path.join(workspace, 'PREFERENCES.md');
      if (await ctx.exists(file)) return 'kept';
      // A workspace before its introduction stays untouched: the first conversation creates it.
      if (!await bootstrapWorkspaceReady(workspace).catch(() => false)) return 'not introduced yet';
      await ctx.write(file, WORKSPACE_DEFAULTS['PREFERENCES.md'], 'seed-once');
      return 'created';
    },
  },
  {
    id: '0008-projects-claude-link', scope: 'root', title: 'дубль CLAUDE.md в проектах',
    async run(ctx) {
      const { root, workspace } = projectLocations(ctx.env);
      const link = path.join(root, 'CLAUDE.md');
      let info;
      try { info = await fs.lstat(link); } catch { return 'absent'; }
      if (!info.isSymbolicLink()) return 'owner file, kept';
      const target = path.resolve(root, await fs.readlink(link));
      if (target !== path.join(workspace, 'CLAUDE.md')) return 'owner link, kept';
      await ctx.remove(link, 'workspace CLAUDE.md is already in every turn');
      return 'removed';
    },
  },
  {
    id: '0009-context-ledger', scope: 'bot', title: 'учёт переданного контекста',
    async run(ctx) {
      const file = path.join(ctx.botDir, LEDGER_FILE);
      if (await ctx.exists(file)) return 'kept';
      await ctx.write(file, JSON.stringify({ sessions: {} }) + '\n', 'empty ledger');
      return 'created';
    },
  },
];
