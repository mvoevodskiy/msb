/**
 * Old /projects and /project commands, sharing [selection](../projects/selection.mjs)
 * and [scaffold](../projects/files.mjs) with menu actions; no separate CLI/session path.
 * With dialogue topics the reply and the chosen project stay on the current topic.
 * Registered-command priority stays with [createBot](./bot.mjs).
 * [Contract](../../tests/reference/parity-projects-contract.txt), [checks](../../tests/projects.test.mjs),
 * [topic choice](../../tests/topic-projects.test.mjs).
 */
import {loadState, updateState} from '../state.mjs';
import {messageThread, topicReplyOptions} from '../sessions/topic.mjs';
import {projectPath, resolveProjectCwd} from '../projects/paths.mjs';
import {createProjectFiles} from '../projects/files.mjs';
import {projectSelectionScope, selectProject, selectTopicProject, topicProjectName} from '../projects/selection.mjs';
import {
  applyResolvedRoute,
  isRoutingEnabled,
  isRoutingMode,
  loadProjectRouting,
  listRoutingProviders,
  normalizeModeToken,
  setForcedRoutingMode,
  ROUTING_MODE_LABELS,
  ROUTING_MODES,
} from '../projects/routing.mjs';
import {projectsScreen,projectCreatedText} from './screens/projects.mjs';
import {TOPIC_LIST_CLOSED} from './screens/shared.mjs';
import {routingModeScreen} from './screens/routing.mjs';
import {routingSettingsHome} from './screens/routing-wizard.mjs';
import {cancelProjectInput} from './forms/projects.mjs';
import {escapeHtml} from './edit.mjs';

const TOPIC_PROJECT_GENERAL = 'Проект выбирается в теме диалога.';
const TOPIC_PROJECT_UNBOUND = 'Эта тема не привязана к сессии.';

async function topicCommandScope(ctx) {
  const {state}=await loadState();
  return {state, scope:projectSelectionScope(state, messageThread(ctx))};
}

function refuseTopicProject(ctx, scope) {
  return ctx.reply(scope.kind==='general' ? TOPIC_PROJECT_GENERAL : TOPIC_PROJECT_UNBOUND, topicReplyOptions(messageThread(ctx)));
}

async function chooseProject(ctx, pending, scope, name) {
  const options=topicReplyOptions(scope.threadId);
  if(scope.kind==='topic') {
    const selected=await selectTopicProject(scope.threadId, name);
    if(!selected) { await ctx.reply(TOPIC_PROJECT_UNBOUND, options); return null; }
  } else await selectProject(name);
  cancelProjectInput(pending, ctx.chat.id);
  return true;
}

export function registerProjectCommands(bot,pending) {
  bot.command('projects',async ctx=>{
    const {state, scope}=await topicCommandScope(ctx);
    if(scope.kind==='general' || scope.kind==='unbound') { await refuseTopicProject(ctx, scope); return; }
    const shown=scope.kind==='topic' ? {...state, activeProject:topicProjectName(state, scope.threadId)} : state;
    const view=await projectsScreen(shown,0,false,process.env,scope.kind==='topic'?TOPIC_LIST_CLOSED:undefined);
    await ctx.reply(view.text,{parse_mode:'HTML',reply_markup:view.keyboard, ...topicReplyOptions(scope.threadId)});
  });
  bot.command('project',async ctx=>{
    const raw=ctx.match?.trim() || '';
    const {state, scope}=await topicCommandScope(ctx);
    const options=topicReplyOptions(scope.threadId || messageThread(ctx));
    if(scope.kind==='general' || scope.kind==='unbound') { await refuseTopicProject(ctx, scope); return; }
    const current=scope.kind==='topic' ? topicProjectName(state, scope.threadId) : state.activeProject;
    if(!raw) {
      const text=current?`📍 Активный проект: <code>${escapeHtml(current)}</code>\n📂 <code>${escapeHtml(projectPath(current))}</code>`
        :'📍 Работаю в <code>~/workspace</code> (по умолчанию)\n\nПереключить: /project <i>название</i>';
      await ctx.reply(text,{parse_mode:'HTML', ...options});return;
    }
    if(raw.startsWith('new ')) {
      const name=raw.slice(4).trim().replace(/[^a-zA-Z0-9_-]/g,'');
      if(!name){await ctx.reply('❌ Название проекта — только латиница, цифры, - и _', options);return;}
      try {
        const directory=await createProjectFiles(name);
        const selected=await chooseProject(ctx, pending, scope, name);
        if(!selected) return;
        const {state:next}=await loadState();
        await ctx.reply(projectCreatedText(name,{directory,engine:next.engine}),{parse_mode:'HTML', ...options});
      } catch(error){await ctx.reply('❌ Ошибка: '+String(error.message), options);}
      return;
    }
    const name=raw.replace(/[^a-zA-Z0-9_-]/g,'');
    if(name==='home'||name==='default') {
      if(!await chooseProject(ctx, pending, scope, undefined)) return;
      await ctx.reply('📍 Переключился на <code>~/workspace</code>',{parse_mode:'HTML', ...options});return;
    }
    try {
      if(!await chooseProject(ctx, pending, scope, name)) return;
      await ctx.reply(`📍 Переключился на проект <code>${escapeHtml(name)}</code>\n📂 <code>${escapeHtml(projectPath(name))}</code>`,{parse_mode:'HTML', ...options});
    } catch {await ctx.reply(`❌ Проект <code>${escapeHtml(name)}</code> не найден.\n\nСоздать: /project new ${escapeHtml(name)}`,{parse_mode:'HTML', ...options});}
  });

  bot.command('type', async ctx => {
    const { state } = await loadState();
    const cwd = await resolveProjectCwd(state);
    let loaded;
    try { loaded = await loadProjectRouting(cwd); }
    catch (error) {
      await ctx.reply(`❌ Настройки: ${escapeHtml(error.message)}`, { parse_mode: 'HTML' });
      return;
    }
    if (!loaded) {
      await ctx.reply('🎛 Маршрутизация выключена: нет <code>.msb/settings.yaml</code> в проекте.', { parse_mode: 'HTML' });
      return;
    }
    if (!isRoutingEnabled(loaded.settings)) {
      const view = routingSettingsHome({
        loaded,
        cwd,
        projectName: state.activeProject || null,
        mode: state.projectTaskMode || null,
      });
      await ctx.reply(view.text, { parse_mode: 'HTML', reply_markup: view.keyboard });
      return;
    }
    const raw = ctx.match?.trim() || '';
    if (!raw) {
      const view = routingModeScreen({
        mode: state.projectTaskMode || loaded.settings.routing.default,
        path: loaded.path,
        apply: loaded.settings.routing.apply,
      });
      await ctx.reply(view.text, { parse_mode: 'HTML', reply_markup: view.keyboard });
      return;
    }
    const mode = normalizeModeToken(raw, loaded.settings.routing.aliases) || (isRoutingMode(raw) ? raw : null);
    if (!mode) {
      await ctx.reply(
        `❌ Неизвестный режим. Доступны: ${ROUTING_MODES.map(id => `<code>${id}</code>`).join(', ')}`,
        { parse_mode: 'HTML' },
      );
      return;
    }
    const route = loaded.settings.routing.types[mode];
    const available = await listRoutingProviders(bot, state);
    if (!available.includes(route.provider)) {
      await ctx.reply(
        `❌ Режим <b>${escapeHtml(ROUTING_MODE_LABELS[mode])}</b> требует «${escapeHtml(route.provider)}».`,
        { parse_mode: 'HTML' },
      );
      return;
    }
    await updateState(s => {
      setForcedRoutingMode(s, mode, loaded.settings.routing.apply);
      return s;
    });
    const applied = await applyResolvedRoute({ bot, route });
    if (!applied.ok) {
      await ctx.reply(`❌ ${escapeHtml(applied.error)}`, { parse_mode: 'HTML' });
      return;
    }
    await ctx.reply(
      `🎛 Режим: <b>${escapeHtml(ROUTING_MODE_LABELS[mode])}</b> → <code>${escapeHtml(route.provider)}</code>`,
      { parse_mode: 'HTML' },
    );
  });
}
