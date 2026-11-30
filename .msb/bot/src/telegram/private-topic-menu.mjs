/**
 * Private topic wizard in the regular Telegram middleware. Creation and recovery
 * use [private-topics](./private-topics.mjs); input belongs to the originating
 * chat and thread. [Navigation tests](../../tests/private-topic-menu.test.mjs).
 */
import { loadState, updateState } from '../state.mjs';
import { bindPendingTopic, createTopicManager, creationError, isOwnerPrivate, messageThread, topicLinks, topicName } from './private-topics.mjs';

const FIRST = 'private-topic-primary-name', NEXT = 'private-topic-new-name';
const names = p => Object.keys(p?.topics || {}).length;

export function privateTopicMenu(api, pending) {
  const provision = createTopicManager(api);
  return async (ctx, next) => {
    if (!isOwnerPrivate(ctx)) return next();
    const { state } = await loadState();
    if (state.privateTopicPilot !== true || Number(state.userId) !== ctx.from.id) return next();
    const profile = state.privateTopics;
    if (!profile && Number(state.chatId) !== ctx.chat.id) return next();
    if (profile && profile.chatId !== ctx.chat.id) return ctx.reply('Темы этого чата ещё не настроены.');
    const thread = messageThread(ctx);
    ctx.privateTopicPilot = true;
    ctx.privateTopicProfile = profile;
    return pending.withTopic(ctx.chat.id, thread, async () => {
      const body = ctx.message?.text || '';
      const cmd = /^\/(newtask|topics|sessions|topicbind|clear|compact|start)(?:@(\w+))?(?:\s+([\s\S]*))?$/i.exec(body);
      if (cmd?.[2] && cmd[2].toLowerCase() !== ctx.me?.username?.toLowerCase()) return next();
      const action = cmd?.[1].toLowerCase(), data = ctx.callbackQuery?.data;
      const named = thread > 1 && profile?.topics?.[thread];
      const secondary = Boolean(named && thread !== profile.primaryThreadId);
      const reply = (text, markup) => ctx.reply(text, {
        ...(thread > 1 ? { message_thread_id: thread } : {}), ...(markup ? { reply_markup: markup } : {}),
      });
      const answer = () => data ? ctx.answerCallbackQuery().catch(() => {}) : Promise.resolve();
      const screen = (p, text) => reply(text || (names(p) ? 'Выбери тему, чтобы продолжить её беседу.' :
        'Пока здесь одна сессия. Для нового дела можно создать вторую.'), topicLinks(p, names(p) > 0 && !secondary));
      async function finish(first, title) {
        try { return await screen(await provision(ctx.chat.id, first, title), 'Темы готовы. Открой нужную беседу.'); }
        catch (err) {
          const p = (await loadState()).state.privateTopics;
          return screen(p, creationError(err, p?.pending));
        }
      }
      if (ctx.message?.forum_topic_created && profile?.pending) {
        await bindPendingTopic(ctx.chat.id, thread, ctx.message.forum_topic_created.name);
        return;
      }
      if (action === 'topicbind') {
        const ok = await bindPendingTopic(ctx.chat.id, thread, topicName(cmd[3]));
        return reply(ok ? 'Тема привязана. Открой /sessions, чтобы продолжить.' : 'Название или тема не совпадают с ожидаемой привязкой.');
      }
      if (data === 'topics:archive') {
        await answer();
        if (secondary) return reply('Архив доступен в основном разговоре.');
        const { sessionsScreen } = await import('./screens/sessions.mjs');
        const view = await sessionsScreen(state, process.env, 0, { fromMenu: false });
        return ctx.reply(view.text, { parse_mode: 'HTML', reply_markup: view.keyboard, link_preview_options: { is_disabled: true } });
      }
      if (action === 'topics' || data === 'topics:continue' ||
          ((action === 'sessions' || data === 'menu:sessions') && (names(profile) || profile?.request))) {
        await answer();
        if (data === 'topics:continue') return finish(null, null);
        return screen(profile);
      }
      if (action === 'newtask' || data === 'menu:newtask') {
        await answer();
        if (profile?.request) return screen(profile, 'Есть незавершённое создание темы.');
        if (state.extAuthBypass !== 'codex' || state.engine === 'oc') return reply('В этой версии отдельные темы поддерживает Codex.');
        const first = !profile?.primaryThreadId;
        pending.set(ctx.chat.id, first ? FIRST : NEXT);
        return reply(first ? 'Как назвать текущую сессию? Она сохранит историю. Затем я спрошу название второй.' :
          'Как назвать новую тему? Отправь название следующим сообщением.');
      }
      const form = pending.get(ctx.chat.id);
      if ((form === FIRST || form === NEXT) && body) {
        if (body.startsWith('/')) { pending.delete(ctx.chat.id); return next(); }
        const title = topicName(body);
        if (!title) return reply('Отправь название одной строкой длиной от 1 до 128 символов.');
        if (form === FIRST) {
          pending.advance(ctx.chat.id, NEXT, { primaryName: title });
          return reply('Как назвать вторую сессию?');
        }
        const primaryName = pending.payload(ctx.chat.id)?.primaryName;
        if (primaryName && primaryName.toLowerCase() === title.toLowerCase()) return reply('Укажи другое название для второй сессии.');
        pending.delete(ctx.chat.id);
        return finish(primaryName, title);
      }
      // Unknown topics must never run commands or forms against the owner's primary session.
      if (thread > 1 && profile && !named) return reply('Тема ещё не привязана. Открой /sessions.');
      if (secondary && action === 'clear') {
        await updateState(s => {
          const row = s.privateTopics?.chatId === ctx.chat.id && s.privateTopics.topics?.[thread];
          if (row && s.privateTopicPilot === true) { delete row.codexSession; delete row.pendingCodexTurn; }
          return s;
        });
        return reply('Контекст этой темы очищен.');
      }
      if (secondary && (action === 'compact' || data?.startsWith('session:') || data?.startsWith('sessions:page:'))) {
        await answer();
        return reply('Эта операция относится к основному разговору. Темы доступны в /sessions.');
      }
      if (secondary && action === 'start') return screen(profile);
      return next();
    });
  };
}
