/**
 * Isolated production ingress: fake Grammy/turn/restart and unavailable native catalog.
 * Native protocol suites explicitly opt in, then install an owned fake CLI before reads.
 * The synthetic HOME owns all bot data; no credential, installer or network setup.
 * Workspace is HOME/workspace so old dirname(base)/projects stays inside HOME.
 * Used by [menu checks](../menu-handlers.test.mjs) and focused form suites.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fixtureClaudeVersion } from './claude-version-fixture.mjs';
import { createBot } from '../../src/telegram/bot.mjs';
import { saveState } from '../../src/state.mjs';
import {isSkillReadCallback} from '../../src/telegram/routes/skills.mjs';

export async function fixture(t, runTurn = async () => ({ ok: true, text: 'fixture' }), { now = Date.now, runtimeProfile = 'msb', claudeCliVersion = '2.1.154', nativeSkills = false, nativeOpenClawSkills = false } = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'msb-menu-'));
  const workspace = path.join(home, 'workspace');
  await fs.mkdir(workspace);
  const previous = { ...process.env };
  let bot;
  process.env.HOME = home; process.env.MSB_BOT_ID = 'default'; process.env.ADMIN_ID = '42';
  process.env.MSB_WORKSPACE_DIR = workspace;
  process.env.MSB_RUNTIME_PROFILE = runtimeProfile;
  process.env.MSB_RUNTIME_ROOT = path.join(home, runtimeProfile === 'jar1' ? '.iia' : '.msb');
  delete process.env.JARVIS_CC_ONLY;
  await fixtureClaudeVersion(home, claudeCliVersion);
  t.after(async () => {
    await bot?.stop();
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
    await fs.rm(home, { recursive: true, force: true });
  });
  const restartRequests = [];
  const markupEdits = [], callbackAnswers = [], commandMenus = [];
  const messages = [], edits = [], editOptions = [], deleted = [], messageOptions = [], typingSignals = [], editSignals = [], replySignals = [];
  const mediaSends = [], forwards = [];
  class Harness {
    handlers = new Map(); commands = new Map(); middleware = [];
    async start() {}
    async stop() {}
    api = {
      config: { use() {} }, setMyCommands: async (commands) => { commandMenus.push(commands); return true; },
      sendChatAction: async (_chat, _action, _options, signal) => { typingSignals.push(signal); return true; },
      sendMessage: async (_chat, text, opts, signal) => { messages.push(text); messageOptions.push(opts); replySignals.push(signal); return { message_id: messages.length }; },
      sendRichMessage: async (chatId, rich, options, signal) => {
        messages.push(rich?.html || '');
        messageOptions.push(options);
        replySignals.push(signal);
        mediaSends.push({ method: 'sendRichMessage', chatId, media: rich, options });
        return { message_id: messages.length };
      },
      forwardMessage: async (chatId, fromChatId, messageId, options) => {
        forwards.push({ chatId, fromChatId, messageId, options });
        return { message_id: 800 + forwards.length, chat: { id: chatId }, message_thread_id: options?.message_thread_id };
      },
      editMessageText: async (_chat, _id, text, options, signal) => { edits.push(text); editOptions.push(options); editSignals.push(signal); },
      editMessageReplyMarkup: async (chatId, messageId, options) => { markupEdits.push({ chatId, messageId, options }); },
      answerCallbackQuery: async (...args) => { callbackAnswers.push(args); },
      deleteMessage: async (_chat, id) => { deleted.push(id); return true; },
      getFile: async () => ({ file_path: 'photos/x.jpg', file_size: 4 }),
      sendVoice: async (chatId, media, options) => { mediaSends.push({ method: 'sendVoice', chatId, media, options }); return { message_id: 900 + mediaSends.length }; },
      sendPhoto: async (chatId, media, options) => { mediaSends.push({ method: 'sendPhoto', chatId, media, options }); return { message_id: 900 + mediaSends.length }; },
      sendDocument: async (chatId, media, options) => { mediaSends.push({ method: 'sendDocument', chatId, media, options }); return { message_id: 900 + mediaSends.length }; },
      sendVideo: async (chatId, media, options) => { mediaSends.push({ method: 'sendVideo', chatId, media, options }); return { message_id: 900 + mediaSends.length }; },
      sendAudio: async (chatId, media, options) => { mediaSends.push({ method: 'sendAudio', chatId, media, options }); return { message_id: 900 + mediaSends.length }; },
      sendAnimation: async (chatId, media, options) => { mediaSends.push({ method: 'sendAnimation', chatId, media, options }); return { message_id: 900 + mediaSends.length }; },
      sendSticker: async (chatId, media, options) => { mediaSends.push({ method: 'sendSticker', chatId, media, options }); return { message_id: 900 + mediaSends.length }; },
    };
    use(fn) { this.middleware.push(fn); }
    command(name, fn) { this.commands.set(name, fn); }
    on(name, fn) { for (const event of Array.isArray(name) ? name : [name]) this.handlers.set(event, fn); }
    async handleUpdate(update) {
      const event = update.callback_query || update.message;
      const ctx = { update, from: event.from, chat: event.message?.chat || event.chat, message: update.message,
        callbackQuery: update.callback_query, api: this.api,
        reply: (text, opts, signal) => this.api.sendMessage(ctx.chat.id, text, opts, signal),
        replyWithRichMessage: (rich, opts, signal) => this.api.sendRichMessage(ctx.chat.id, rich, opts, signal),
        answerCallbackQuery: async (...args) => { callbackAnswers.push(args); } };
      const text = ctx.message?.text;
      const command = text?.match(/^\/([^@\s]+)(?:@\S+)?(?:\s+([\s\S]*))?$/);
      if (command) ctx.match = command[2] || '';
      const mediaHandler = update.message?.photo ? 'message:photo'
        : update.message?.video || update.message?.video_note ? 'message:video'
          : update.message?.animation ? 'message:animation'
            : update.message?.document ? 'message:document'
              : update.message?.sticker ? 'message:sticker'
                : update.message?.audio ? 'message:audio'
                  : update.message?.voice ? 'message:voice' : 'message:text';
      const handler = ctx.callbackQuery ? this.handlers.get('callback_query:data')
        : command ? this.commands.get(command[1]) || this.handlers.get('message:text')
          : this.handlers.get(text ? 'message:text' : mediaHandler);
      const step = (i) => i < this.middleware.length ? this.middleware[i](ctx, () => step(i + 1)) : handler?.(ctx);
      return step(0);
    }
  }
  bot = createBot({ botToken: 'fake', botId: 'default', adminId: 42, workspace, timezone: 'Europe/Moscow' }, { bot: new Harness(), runTurn, readOpenClawSkills: nativeOpenClawSkills ? undefined : async () => [], now, restart: () => restartRequests.push(0) });
  if (!nativeSkills) bot[Symbol.for('msb.skillsProvider')] = async () => ({ok:false});
  await saveState({ engine: 'cc', extAuthBypass: 'codex', ccSessionId: 'ext:codex:0199a213-81c0-7800-8aa1-bbab2a035a53', dailySpendLimit: 10 });
  const storeFile = path.join(process.env.MSB_RUNTIME_ROOT, 'bots/default/ext-providers.json');
  await fs.writeFile(storeFile, JSON.stringify({ version: 1, active: 'codex', models: { codex: 'gpt-6.1-terra' }, efforts: { codex: 'max' } }));
  const callback = async (data, uid = 42, { chatId = 42, messageId = 1, threadId, replyMarkup, waitForRender = true } = {}) => {
    const tasks = Symbol.for('msb.callbackTasks');
    const prior = new Set(bot[tasks] || []);
    await bot.handleUpdate({ callback_query: { id: 'q', data, from: { id: uid }, message: {
      message_id: messageId, chat: { id: chatId },
      ...(threadId ? { message_thread_id: threadId } : {}),
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    } } });
    // UI assertions wait only their own newly detached catalog view. Latency/
    // shutdown tests use waitForRender:false; never drain an older status task.
    if (waitForRender && (['menu:agent','settings:model','settings:model:ver','settings:effort'].includes(data) || isSkillReadCallback(data))) {
      await Promise.allSettled([...(bot[tasks] || [])].filter(p => !prior.has(p)));
    }
  };
  const message = async (text, uid = 42, {waitForRender=true}={}) => {
    const tasks=Symbol.for('msb.callbackTasks'),prior=new Set(bot[tasks] || []);
    await bot.handleUpdate({message:{message_id:99,text,from:{id:uid},chat:{id:42}}});
    if(waitForRender && /^\/skills(?:@\S+)?(?:\s|$)/.test(text))await Promise.allSettled([...(bot[tasks] || [])].filter(p=>!prior.has(p)));
  };
  return { home, workspace, bot, callback, message, markupEdits, callbackAnswers, commandMenus, messages, edits, editOptions, deleted, messageOptions, typingSignals, editSignals, replySignals, mediaSends, forwards, storeFile, restartRequests };
}
