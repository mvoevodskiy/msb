import { Bot, InlineKeyboard } from 'grammy';
import { isInstallerAdmin } from '../config.mjs';
import { isTelegramBotToken, ownerLabel } from '../store/clients.mjs';
import { buildAccessScript } from './access-script.mjs';
import { hubLogin } from '../ssh/admin-bootstrap.mjs';

export function createInstallerBot(ctx) {
  const { config, auth, intents, worker, clients, secretBox } = ctx;
  if (!config.botToken) return null;

  const bot = new Bot(config.botToken);
  const sessions = new Map(); // tg_user_id -> { step, type, intentId }

  function isAdmin(userId) {
    return isInstallerAdmin(config.adminIds, userId);
  }

  async function guard(ctx) {
    if (isAdmin(ctx.from?.id)) return true;
    if (ctx.callbackQuery) await ctx.answerCallbackQuery().catch(() => {});
    await ctx.reply('Нет доступа к установщику.').catch(() => {});
    return false;
  }

  async function userToken(tgUserId) {
    // выдаём/переиспользуем installer_session на лету
    const issued = await auth.issueToken({
      tgUserId,
      kind: 'installer_session',
      scopes: ['core:read', 'ext:read', 'install:ext', 'install:empty', 'web:open'],
      expiresAt: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
    });
    return issued.token;
  }

  function mainKeyboard() {
    return new InlineKeyboard()
      .text('Создать сервер', 'inst:hoster')
      .row()
      .text('Настроить систему', 'inst:setup')
      .row()
      .text('Миграция IIA → MSB', 'inst:migrate')
      .row()
      .text('Клиенты', 'inst:clients')
      .row()
      .text('Мои установки', 'inst:list')
      .row()
      .text('Открыть веб', 'inst:web');
  }

  bot.command('start', async (ctx) => {
    if (!(await guard(ctx))) return;
    await ctx.reply(
      'Установщик MSB: новый сервер, первичная настройка или миграция с IIA.',
      { reply_markup: mainKeyboard() },
    );
  });

  bot.callbackQuery('inst:home', async (ctx) => {
    if (!(await guard(ctx))) return;
    await ctx.answerCallbackQuery();
    sessions.delete(ctx.from.id);
    await ctx.reply('Выбери действие:', { reply_markup: mainKeyboard() });
  });

  bot.callbackQuery('inst:hoster', async (ctx) => {
    if (!(await guard(ctx))) return;
    await ctx.answerCallbackQuery();
    const kb = new InlineKeyboard()
      .text('Hetzner', 'inst:hoster:hetzner')
      .text('NetAngels', 'inst:hoster:netangels');
    await ctx.reply('Чья площадка? Токен будет только у этого пользователя.', { reply_markup: kb });
  });

  bot.callbackQuery(/^inst:hoster:(hetzner|netangels)$/, async (ctx) => {
    if (!(await guard(ctx))) return;
    await ctx.answerCallbackQuery();
    sessions.set(ctx.from.id, { step: 'await_hoster_token', provider: ctx.match[1] });
    const name = ctx.match[1] === 'netangels' ? 'NetAngels' : 'Hetzner Cloud';
    await ctx.reply(`Пришли токен ${name}. Токен бота на этом шаге не нужен.`);
  });

  bot.callbackQuery('inst:setup', async (ctx) => {
    if (!(await guard(ctx))) return;
    await ctx.answerCallbackQuery();
    await askSetupUser(ctx);
  });

  bot.callbackQuery('inst:migrate', async (ctx) => {
    if (!(await guard(ctx))) return;
    await ctx.answerCallbackQuery();
    await askSetupUser(ctx, 'iia');
  });

  bot.callbackQuery('inst:user:root', async (ctx) => {
    if (!(await guard(ctx))) return;
    await ctx.answerCallbackQuery();
    if (sessions.get(ctx.from.id)?.step !== 'await_setup_user') return;
    await acceptSetupUser(ctx, 'root');
  });

  bot.callbackQuery('inst:clients', async (ctx) => {
    if (!(await guard(ctx))) return;
    await ctx.answerCallbackQuery();
    await sendClients(ctx);
  });

  bot.callbackQuery('inst:web', async (ctx) => {
    if (!(await guard(ctx))) return;
    await ctx.answerCallbackQuery();
    const link = await auth.createWebLink({ tgUserId: ctx.from.id });
    const url = `${config.baseUrl}/?t=${encodeURIComponent(link.token)}`;
    await ctx.reply(`Одноразовая ссылка (до ${link.expires_at}):\n${url}`);
  });

  bot.callbackQuery('inst:list', async (ctx) => {
    if (!(await guard(ctx))) return;
    await ctx.answerCallbackQuery();
    await sendInstallationList(ctx);
  });

  bot.callbackQuery(/^inst:open:(.+)$/, async (ctx) => {
    if (!(await guard(ctx))) return;
    await ctx.answerCallbackQuery();
    const rec = await clients.getInstallation(ctx.match[1]);
    if (!rec) {
      await ctx.reply('Установка не найдена.');
      return;
    }
    await ctx.reply(installationState(rec), { reply_markup: installationActions(rec.id) });
  });

  bot.callbackQuery(/^inst:status:(.+)$/, async (ctx) => {
    if (!(await guard(ctx))) return;
    await ctx.answerCallbackQuery();
    const rec = await clients.getInstallation(ctx.match[1]);
    if (!rec) {
      await ctx.reply('Установка не найдена.');
      return;
    }
    await ctx.reply(installationState(rec), { reply_markup: installationActions(rec.id) });
  });

  bot.callbackQuery(/^inst:reinstall:(.+)$/, async (ctx) => {
    if (!(await guard(ctx))) return;
    await ctx.answerCallbackQuery();
    const rec = await clients.getInstallation(ctx.match[1]);
    if (!rec?.host) {
      await ctx.reply('У сервера ещё нет адреса.');
      return;
    }
    const kb = new InlineKeyboard().text('Переустановить', `inst:reinstall-go:${rec.id}`);
    await ctx.reply(`Переустановить ${rec.id} на ${rec.host}? Повторится настройка msb-admin и адрес обновлений.`, { reply_markup: kb });
  });

  bot.callbackQuery(/^inst:reinstall-go:(.+)$/, async (ctx) => {
    if (!(await guard(ctx))) return;
    await ctx.answerCallbackQuery();
    const rec = await clients.getInstallation(ctx.match[1]);
    if (!rec?.host) {
      await ctx.reply('У сервера ещё нет адреса.');
      return;
    }
    const intent = await intents.create({
      type: 'system_setup',
      tg_user_id: ctx.from.id,
      host: rec.host,
      port: rec.port || 22,
      ssh_user: hubLogin(rec),
      installation_id: rec.id,
    });
    await worker.enqueue(intent.id);
    await ctx.reply(`Переустановка ${rec.id} @ ${rec.host}.`);
    watchSetup(ctx, intent.id);
  });

  bot.callbackQuery(/^inst:installbot:(.+)$/, async (ctx) => {
    if (!(await guard(ctx))) return;
    await ctx.answerCallbackQuery();
    const rec = await clients.getInstallation(ctx.match[1]);
    if (!rec?.host) {
      await ctx.reply('У сервера ещё нет адреса.');
      return;
    }
    sessions.set(ctx.from.id, { step: 'await_install_token', installationId: rec.id });
    await ctx.reply(`Токен Telegram-бота для ${rec.host}. Обязателен, на хабе не останется.`);
  });

  bot.callbackQuery(/^inst:rebot:(.+)$/, async (ctx) => {
    if (!(await guard(ctx))) return;
    await ctx.answerCallbackQuery();
    const rec = await clients.getInstallation(ctx.match[1]);
    if (!rec?.host) {
      await ctx.reply('У сервера ещё нет адреса.');
      return;
    }
    const kb = new InlineKeyboard()
      .text('С данными', `inst:rebot-keep:${rec.id}`)
      .text('Без данных', `inst:rebot-wipe:${rec.id}`);
    await ctx.reply(
      `Переустановить бота на ${rec.host}? С данными останутся сессии, переписки и настройки. Без данных они удаляются. workspace и projects не трогаю.`,
      { reply_markup: kb },
    );
  });

  bot.callbackQuery(/^inst:rebot-keep:(.+)$/, async (ctx) => {
    if (!(await guard(ctx))) return;
    await ctx.answerCallbackQuery();
    const rec = await clients.getInstallation(ctx.match[1]);
    if (!rec?.host) {
      await ctx.reply('У сервера ещё нет адреса.');
      return;
    }
    const intent = await intents.create({
      type: 'bot_install',
      tg_user_id: ctx.from.id,
      host: rec.host,
      port: rec.port || 22,
      ssh_user: hubLogin(rec),
      installation_id: rec.id,
      reinstall: 'keep',
    });
    await worker.enqueue(intent.id);
    await ctx.reply(`Переустанавливаю бота на ${rec.host}. Данные оставляю.`);
    watchSetup(ctx, intent.id, 90);
  });

  bot.callbackQuery(/^inst:rebot-wipe:(.+)$/, async (ctx) => {
    if (!(await guard(ctx))) return;
    await ctx.answerCallbackQuery();
    const rec = await clients.getInstallation(ctx.match[1]);
    if (!rec?.host) {
      await ctx.reply('У сервера ещё нет адреса.');
      return;
    }
    sessions.set(ctx.from.id, { step: 'await_install_token', installationId: rec.id, reinstall: 'wipe' });
    await ctx.reply(`Данные бота на ${rec.host} будут удалены. Пришли токен Telegram-бота. На хабе он не останется.`);
  });

  bot.callbackQuery(/^inst:token:(.+)$/, async (ctx) => {
    if (!(await guard(ctx))) return;
    await ctx.answerCallbackQuery();
    const rec = await clients.getInstallation(ctx.match[1]);
    if (!rec?.host) {
      await ctx.reply('У сервера ещё нет адреса.');
      return;
    }
    sessions.set(ctx.from.id, { step: 'await_change_token', installationId: rec.id });
    await ctx.reply(`Новый токен бота для ${rec.host}. На хабе он не останется.`);
  });

  bot.callbackQuery(/^inst:admin:(.+)$/, async (ctx) => {
    if (!(await guard(ctx))) return;
    await ctx.answerCallbackQuery();
    const rec = await clients.getInstallation(ctx.match[1]);
    if (!rec?.host) {
      await ctx.reply('У сервера ещё нет адреса.');
      return;
    }
    sessions.set(ctx.from.id, { step: 'await_change_admin', installationId: rec.id });
    await ctx.reply('Новый ID админа. Число.', { reply_markup: selfKeyboard() });
  });

  bot.callbackQuery('inst:self', async (ctx) => {
    if (!(await guard(ctx))) return;
    await ctx.answerCallbackQuery();
    const session = sessions.get(ctx.from.id);
    const raw = String(ctx.from.id);
    if (session?.step === 'await_install_owner') {
      await acceptInstallOwner(ctx, session, raw);
      return;
    }
    if (session?.step === 'await_change_admin') {
      await acceptChangeAdmin(ctx, session, raw);
      return;
    }
    if (session?.step === 'await_setup_owner') {
      await acceptSetupOwner(ctx, session, raw);
    }
  });

  bot.callbackQuery(/^inst:rmbotask:(.+)$/, async (ctx) => {
    if (!(await guard(ctx))) return;
    await ctx.answerCallbackQuery();
    const rec = await clients.getInstallation(ctx.match[1]);
    if (!rec?.host) {
      await ctx.reply('У сервера ещё нет адреса.');
      return;
    }
    const kb = new InlineKeyboard().text('Удалить бота', `inst:rmbot:${rec.id}`);
    await ctx.reply(`Остановить всех ботов на ${rec.host} и убрать их данные? Сервер останется.`, { reply_markup: kb });
  });

  bot.callbackQuery(/^inst:rmbot:(.+)$/, async (ctx) => {
    if (!(await guard(ctx))) return;
    await ctx.answerCallbackQuery();
    const rec = await clients.getInstallation(ctx.match[1]);
    if (!rec?.host) {
      await ctx.reply('У сервера ещё нет адреса.');
      return;
    }
    const intent = await intents.create({
      type: 'bot_remove',
      tg_user_id: ctx.from.id,
      host: rec.host,
      port: rec.port || 22,
      ssh_user: hubLogin(rec),
      installation_id: rec.id,
    });
    await worker.enqueue(intent.id);
    await ctx.reply(`Снимаю бота на ${rec.host}.`);
    watchSetup(ctx, intent.id, 12);
  });

  bot.callbackQuery(/^inst:rmsrvask:(.+)$/, async (ctx) => {
    if (!(await guard(ctx))) return;
    await ctx.answerCallbackQuery();
    const rec = await clients.getInstallation(ctx.match[1]);
    if (!rec?.provider_server_id) {
      await ctx.reply('У записи нет сервера хостера.');
      return;
    }
    const kb = new InlineKeyboard().text('Удалить сервер', `inst:rmsrv:${rec.id}`);
    await ctx.reply(`Удалить сервер ${rec.host || rec.provider_server_id} у хостера? Это не восстановить.`, { reply_markup: kb });
  });

  bot.callbackQuery(/^inst:rmsrv:(.+)$/, async (ctx) => {
    if (!(await guard(ctx))) return;
    await ctx.answerCallbackQuery();
    const rec = await clients.getInstallation(ctx.match[1]);
    if (!rec?.provider_server_id) {
      await ctx.reply('У записи нет сервера хостера.');
      return;
    }
    const intent = await intents.create({
      type: 'server_delete',
      tg_user_id: ctx.from.id,
      host: rec.host || null,
      port: rec.port || 22,
      installation_id: rec.id,
      provider_server_id: rec.provider_server_id,
    });
    await worker.enqueue(intent.id);
    await ctx.reply(`Удаляю сервер ${rec.host || rec.provider_server_id}.`);
    watchSetup(ctx, intent.id, 18);
  });

  bot.callbackQuery(/^inst:dropask:(.+)$/, async (ctx) => {
    if (!(await guard(ctx))) return;
    await ctx.answerCallbackQuery();
    const kb = new InlineKeyboard().text('Удалить ключ msb-admin', `inst:dropkey:${ctx.match[1]}`);
    await ctx.reply(`Удалить ключ хаба у msb-admin на ${ctx.match[1]}?`, { reply_markup: kb });
  });

  bot.callbackQuery(/^inst:nobackup:(.+)$/, async (ctx) => {
    if (!(await guard(ctx))) return;
    await ctx.answerCallbackQuery();
    const intent = await intents.get(ctx.match[1]);
    if (!intent || intent.migrate_from !== 'iia' || intent.status !== 'awaiting_backup_confirm') return;
    intent.skip_iia_backup = true;
    intent.error = null;
    await intents.save(intent);
    await worker.enqueue(intent.id);
    await ctx.reply('Продолжаю миграцию без резервной копии.');
    watchSetup(ctx, intent.id);
  });

  bot.callbackQuery(/^inst:retry:(.+)$/, async (ctx) => {
    if (!(await guard(ctx))) return;
    await ctx.answerCallbackQuery();
    const intentId = ctx.match[1];
    await worker.enqueue(intentId);
    await ctx.reply(`Повторная проверка запущена для ${intentId}`);
  });

  bot.command('drop_admin_key', async (ctx) => {
    if (!(await guard(ctx))) return;
    const installationId = String(ctx.match || '').trim();
    if (!installationId) {
      await ctx.reply('Команда: /drop_admin_key <id сервера из «Клиенты».');
      return;
    }
    const kb = new InlineKeyboard().text('Удалить ключ msb-admin', `inst:dropkey:${installationId}`);
    await ctx.reply(`Удалить ключ хаба у msb-admin на ${installationId}?`, { reply_markup: kb });
  });

  bot.callbackQuery(/^inst:dropkey:(.+)$/, async (ctx) => {
    if (!(await guard(ctx))) return;
    await ctx.answerCallbackQuery();
    const result = await worker.dropAdminKey(ctx.match[1]);
    if (!result.ok) {
      await ctx.reply(`Ключ не снят: ${result.error}`);
      return;
    }
    await ctx.reply(`Ключ msb-admin снят на ${ctx.match[1]}.`);
  });

  bot.on('message:text', async (ctx) => {
    if (!(await guard(ctx))) return;
    const s = sessions.get(ctx.from.id);
    const raw = ctx.message.text.trim();
    if (raw.startsWith('/')) return;
    if (s?.step === 'await_hoster_token') {
      await acceptHosterToken(ctx, raw);
      return;
    }
    if (s?.step === 'await_bot_token') {
      await acceptBotToken(ctx, s, raw);
      return;
    }
    if (s?.step === 'await_setup_user') {
      await acceptSetupUser(ctx, raw);
      return;
    }
    if (s?.step === 'await_setup_owner') {
      await acceptSetupOwner(ctx, s, raw);
      return;
    }
    if (s?.step === 'await_setup_token') {
      await acceptSetupToken(ctx, s, raw);
      return;
    }
    if (s?.step === 'await_install_token') {
      await acceptInstallToken(ctx, s, raw);
      return;
    }
    if (s?.step === 'await_install_owner') {
      await acceptInstallOwner(ctx, s, raw);
      return;
    }
    if (s?.step === 'await_change_token') {
      await acceptChangeToken(ctx, s, raw);
      return;
    }
    if (s?.step === 'await_change_admin') {
      await acceptChangeAdmin(ctx, s, raw);
      return;
    }
    if (s?.step === 'await_setup_host') {
      await acceptSetupHost(ctx, s, raw);
    }
  });

  function splitHost(raw) {
    let host = raw.trim();
    let port = 22;
    if (host.includes(':') && !host.includes('://')) {
      const [h, p] = host.split(':');
      host = h;
      port = Number(p) || 22;
    }
    if (!host || /\s/.test(host)) return { host: '', port };
    return { host, port };
  }

  function installationActions(installationId) {
    return new InlineKeyboard()
      .text('Состояние', `inst:status:${installationId}`)
      .text('Переустановка', `inst:reinstall:${installationId}`)
      .row()
      .text('Установить бота', `inst:installbot:${installationId}`)
      .row()
      .text('Переустановить бота', `inst:rebot:${installationId}`)
      .row()
      .text('Сменить токен', `inst:token:${installationId}`)
      .text('Сменить ID', `inst:admin:${installationId}`)
      .row()
      .text('Удалить бота', `inst:rmbotask:${installationId}`)
      .text('Удалить сервер', `inst:rmsrvask:${installationId}`)
      .row()
      .text('Снять ключ', `inst:dropask:${installationId}`);
  }

  function installationState(rec) {
    const where = rec.host ? `${rec.host}:${rec.port || 22}` : 'без адреса';
    return [
      rec.id,
      `Владелец: ${ownerLabel(rec)}`,
      `Адрес: ${where}`,
      `Вход: ${rec.ssh_user || 'root'}`,
      `Админ бота: ${rec.admin_tg_user_id || 'не задан'}`,
      `Статус: ${rec.status}${rec.error ? ` (${rec.error})` : ''}`,
      `Откуда: ${rec.origin || ''}`,
    ].join('\n');
  }

  async function sendInstallationList(ctx) {
    const list = await clients.listInstallations();
    if (!list.length) {
      await ctx.reply('Установок пока нет.', { reply_markup: mainKeyboard() });
      return;
    }
    const kb = new InlineKeyboard();
    for (const item of list.slice(0, 10)) {
      const label = `${item.host || item.id} · ${item.status}`.slice(0, 40);
      kb.text(label, `inst:open:${item.id}`).row();
    }
    const extra = list.length > 10 ? `\nПоказаны 10 из ${list.length}.` : '';
    await ctx.reply(`Выбери установку.${extra}`, { reply_markup: kb });
  }

  async function sendClients(ctx) {
    const list = await clients.listInstallations();
    if (!list.length) {
      await ctx.reply('Клиентов пока нет.', { reply_markup: mainKeyboard() });
      return;
    }
    const lines = list.slice(0, 20).map((item) => {
      const where = [item.name, item.host].filter(Boolean).join(' ');
      return `• ${ownerLabel(item)} — ${where || 'без адреса'} — ${item.status}\n  ${item.id}`;
    });
    await ctx.reply(lines.join('\n'), { reply_markup: mainKeyboard() });
  }

  function watchSetup(ctx, intentId, rounds = 18) {
    (async () => {
      for (let i = 0; i < rounds; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10000));
        const cur = await intents.get(intentId);
        if (!cur) return;
        const installation = cur.installation_id ? await clients.getInstallation(cur.installation_id) : null;
        const who = installation ? ownerLabel(installation) : String(cur.tg_user_id);
        if (cur.status === 'awaiting_backup_confirm') {
          const need = formatBytes(cur.result?.backup_need);
          const free = formatBytes(cur.result?.backup_free);
          const kb = new InlineKeyboard().text('Продолжить без копии', `inst:nobackup:${intentId}`);
          await ctx.reply(
            `Для резервной копии IIA не хватает места: нужно ${need}, свободно ${free}.\nПродолжить миграцию без копии? Откат к состоянию до миграции тогда будет недоступен.`,
            { reply_markup: kb },
          );
          return;
        }
        if (cur.status !== 'done' && cur.status !== 'failed') continue;
        if (cur.status === 'done' && cur.type === 'bot_remove') {
          await ctx.reply(`Боты сняты с ${cur.host}. Сервер на месте.`);
          return;
        }
        if (cur.status === 'done' && cur.type === 'server_delete') {
          await ctx.reply(`Сервер удалён у хостера: ${cur.host || installation?.provider_server_id || intentId}.`);
          return;
        }
        if (cur.status === 'done' && cur.type === 'bot_install') {
          const data = cur.reinstall === 'keep'
            ? ' Данные оставлены.'
            : cur.reinstall === 'wipe'
              ? ' Данные бота удалены.'
              : '';
          await ctx.reply(`Бот запущен: msb-bot@default на ${cur.host}.${data}`);
          return;
        }
        if (cur.status === 'done') {
          const backup = installation?.iia_backup
            ? `\nРезервная копия: ${installation.iia_backup}`
            : installation?.backup_skipped
              ? '\nРезервная копия не создана.'
              : '';
          await ctx.reply(`Готово: ${who}, ${cur.host}. Ключ msb-admin оставлен.${backup}`);
        } else {
          await ctx.reply(`Не вышло (${cur.error || cur.status}). ${who}. Запись ${cur.installation_id || intentId}.`);
        }
        return;
      }
    })().catch(() => {});
  }

  function sessionProvider(session) {
    return session?.provider === 'netangels' || session?.provider === 'hetzner'
      ? session.provider
      : config.hoster.provider;
  }

  async function acceptHosterToken(ctx, raw) {
    if (isTelegramBotToken(raw)) {
      await ctx.reply('Это токен бота. Пришли токен площадки.');
      return;
    }
    const provider = sessionProvider(sessions.get(ctx.from.id));
    try {
      const client = await clients.upsertFromTelegram(ctx.from);
      const account = await clients.savePlatformToken(client.tg_user_id, {
        provider,
        token: raw,
      });
      sessions.set(ctx.from.id, {
        step: 'await_bot_token',
        platformAccountId: account.id,
        provider,
      });
      await ctx.deleteMessage().catch(() => {});
      await ctx.reply('Токен площадки сохранён. Пришли токен Telegram-бота — на хабе он не останется.');
    } catch {
      await ctx.reply('Токен площадки не принят. Пришли его ещё раз.');
    }
  }

  async function acceptBotToken(ctx, session, raw) {
    if (!isTelegramBotToken(raw)) {
      await ctx.reply('Нужен токен Telegram-бота, вида 123456:AA....');
      return;
    }
    const client = await clients.upsertFromTelegram(ctx.from);
    const installation = await clients.createInstallation({
      owner_tg_user_id: client.tg_user_id,
      owner_username: client.username,
      owner_name: client.name,
      origin: 'hoster',
      provider: session.provider || config.hoster.provider,
      platform_account_id: session.platformAccountId,
      ssh_user: 'root',
      status: 'creating',
    });
    secretBox.put(installation.id, raw);
    await ctx.deleteMessage().catch(() => {});
    const intent = await intents.create({
      type: 'system_setup',
      tg_user_id: ctx.from.id,
      ssh_user: 'root',
      installation_id: installation.id,
      platform_account_id: session.platformAccountId,
    });
    sessions.delete(ctx.from.id);
    await worker.enqueue(intent.id);
    await ctx.reply(
      `Сервер создаётся для ${ownerLabel(installation)}.\nЗапись ${installation.id}. Токен бота на хабе не сохраняю.`,
      { reply_markup: mainKeyboard() },
    );
    watchSetup(ctx, intent.id);
  }

  function askSetupUser(ctx, migrateFrom) {
    sessions.set(ctx.from.id, { step: 'await_setup_user', migrateFrom: migrateFrom || null });
    const text = migrateFrom === 'iia'
      ? 'Миграция IIA → MSB. Имя пользователя для первого входа. Каталог .iia останется на сервере.'
      : 'Имя пользователя для первого входа. По умолчанию root.';
    return ctx.reply(text, { reply_markup: new InlineKeyboard().text('root', 'inst:user:root') });
  }

  function codeBlock(text) {
    const escaped = String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    return `<pre>${escaped}</pre>`;
  }

  function formatBytes(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return String(value ?? '');
    if (n < 1024) return `${n} Б`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} КБ`;
    if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} МБ`;
    return `${(n / 1024 / 1024 / 1024).toFixed(1)} ГБ`;
  }

  async function acceptSetupUser(ctx, raw) {
    const current = sessions.get(ctx.from.id);
    const lowered = raw.trim().toLowerCase();
    const username = raw.trim() === '-' || lowered === 'root' || lowered === 'по умолчанию' ? 'root' : raw.trim();
    if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(username)) {
      await ctx.reply('Имя пользователя: латиница, цифры, _ и -. По умолчанию root.');
      return;
    }
    sessions.set(ctx.from.id, { step: 'await_setup_host', username, migrateFrom: current?.migrateFrom || null });
    const script = buildAccessScript({ publicKey: worker.getPublicKey(), username });
    const lead = current?.migrateFrom === 'iia'
      ? `Вставь это на сервере под ${username}, затем пришли хост. Данные .iia будут скопированы в .msb, исходный каталог не удаляется.`
      : `Вставь это на сервере под ${username}, затем пришли хост.`;
    await ctx.reply(lead);
    await ctx.reply(codeBlock(script), { parse_mode: 'HTML' });
  }

  async function acceptSetupHost(ctx, session, raw) {
    const { host, port } = splitHost(raw);
    if (!host) {
      await ctx.reply('Пришли хост одной строкой.');
      return;
    }
    if (session.migrateFrom !== 'iia') {
      sessions.set(ctx.from.id, {
        step: 'await_setup_owner',
        username: session.username || 'root',
        host,
        port,
      });
      await ctx.reply('ID владельца в Telegram. Число, не имя.', { reply_markup: selfKeyboard() });
      return;
    }
    const client = await clients.upsertFromTelegram(ctx.from);
    const installation = await clients.createInstallation({
      owner_tg_user_id: client.tg_user_id,
      owner_username: client.username,
      owner_name: client.name,
      origin: 'iia_migration',
      host,
      port,
      ssh_user: session.username || 'root',
      status: 'creating',
    });
    const intent = await intents.create({
      type: 'system_setup',
      tg_user_id: ctx.from.id,
      host,
      port,
      ssh_user: session.username || 'root',
      installation_id: installation.id,
      migrate_from: 'iia',
    });
    sessions.delete(ctx.from.id);
    await worker.enqueue(intent.id);
    await ctx.reply(
      `${installation.reused ? 'Сервер уже есть.' : 'Настройка'} ${installation.id} для ${ownerLabel(installation)} @ ${host}.`,
      { reply_markup: mainKeyboard() },
    );
    watchSetup(ctx, intent.id);
  }

  function selfKeyboard() {
    return new InlineKeyboard().text('себе', 'inst:self');
  }

  function parseOwnerId(raw) {
    const ownerId = Number(String(raw).trim());
    return Number.isSafeInteger(ownerId) && ownerId > 0 ? ownerId : 0;
  }

  async function acceptInstallToken(ctx, session, raw) {
    if (!isTelegramBotToken(raw)) {
      await ctx.reply('Нужен токен Telegram-бота, вида 123456:AA....');
      return;
    }
    const rec = await clients.getInstallation(session.installationId);
    if (!rec?.host) {
      sessions.delete(ctx.from.id);
      await ctx.reply('Установка не найдена.');
      return;
    }
    secretBox.put(rec.id, raw.trim());
    await ctx.deleteMessage().catch(() => {});
    sessions.set(ctx.from.id, { step: 'await_install_owner', installationId: rec.id });
    await ctx.reply('ID пользователя в Telegram.', { reply_markup: selfKeyboard() });
  }

  async function acceptInstallOwner(ctx, session, raw) {
    const ownerId = parseOwnerId(raw);
    if (!ownerId) {
      await ctx.reply('ID пользователя — целое число Telegram.', { reply_markup: selfKeyboard() });
      return;
    }
    const rec = await clients.getInstallation(session.installationId);
    if (!rec?.host) {
      sessions.delete(ctx.from.id);
      await ctx.reply('Установка не найдена.');
      return;
    }
    if (!secretBox.peek(rec.id)) {
      sessions.set(ctx.from.id, { step: 'await_install_token', installationId: rec.id });
      await ctx.reply('Токен бота обязателен. Пришли его ещё раз.');
      return;
    }
    const intent = await intents.create({
      type: 'bot_install',
      tg_user_id: ctx.from.id,
      host: rec.host,
      port: rec.port || 22,
      ssh_user: hubLogin(rec),
      installation_id: rec.id,
      admin_tg_user_id: ownerId,
      reinstall: session.reinstall === 'wipe' ? 'wipe' : null,
    });
    sessions.delete(ctx.from.id);
    await worker.enqueue(intent.id);
    await ctx.reply(`Ставлю бота на ${rec.host} для ${ownerId}. Это занимает несколько минут.`);
    watchSetup(ctx, intent.id, 90);
  }

  async function acceptChangeToken(ctx, session, raw) {
    if (!isTelegramBotToken(raw)) {
      await ctx.reply('Нужен токен Telegram-бота, вида 123456:AA....');
      return;
    }
    const token = raw.trim();
    await ctx.deleteMessage().catch(() => {});
    sessions.delete(ctx.from.id);
    const result = await worker.setBotToken(session.installationId, token);
    if (!result.ok) {
      await ctx.reply(`Токен не записан (${result.error}).`);
      return;
    }
    await ctx.reply('Токен бота записан на сервере. На хабе его нет.');
  }

  async function acceptChangeAdmin(ctx, session, raw) {
    const ownerId = parseOwnerId(raw);
    if (!ownerId) {
      await ctx.reply('ID админа — целое число Telegram.', { reply_markup: selfKeyboard() });
      return;
    }
    sessions.delete(ctx.from.id);
    const result = await worker.setAdminId(session.installationId, ownerId);
    if (!result.ok) {
      await ctx.reply(`ID админа не записан (${result.error}).`);
      return;
    }
    await ctx.reply(`ID админа на сервере: ${ownerId}.`);
  }

  async function acceptSetupOwner(ctx, session, raw) {
    const ownerId = Number(raw.trim());
    if (!Number.isSafeInteger(ownerId) || ownerId <= 0) {
      await ctx.reply('ID владельца — целое число Telegram.');
      return;
    }
    sessions.set(ctx.from.id, { ...session, step: 'await_setup_token', ownerId });
    await ctx.reply('Пришли токен Telegram-бота. На хабе он не останется.');
  }

  async function acceptSetupToken(ctx, session, raw) {
    if (!isTelegramBotToken(raw)) {
      await ctx.reply('Нужен токен Telegram-бота, вида 123456:AA....');
      return;
    }
    const installation = await clients.createInstallation({
      owner_tg_user_id: session.ownerId,
      origin: 'setup',
      host: session.host,
      port: session.port,
      ssh_user: session.username || 'root',
      status: 'creating',
    });
    secretBox.put(installation.id, raw.trim());
    const intent = await intents.create({
      type: 'system_setup',
      tg_user_id: ctx.from.id,
      host: session.host,
      port: session.port,
      ssh_user: session.username || 'root',
      installation_id: installation.id,
    });
    await ctx.deleteMessage().catch(() => {});
    sessions.delete(ctx.from.id);
    await worker.enqueue(intent.id);
    await ctx.reply(
      `${installation.reused ? 'Сервер уже есть.' : 'Настройка'} ${installation.id} для ${ownerLabel(installation)} @ ${session.host}.`,
      { reply_markup: mainKeyboard() },
    );
    watchSetup(ctx, intent.id);
  }

  return {
    bot,
    handleUpdate: async (update) => {
      try {
        await bot.handleUpdate(update);
      } catch (err) {
        console.error('[bot]', String(err?.message || err).slice(0, 300));
      }
    },
    async start() {
      if (!config.adminIds.length) {
        console.log('[bot] INSTALLER_ADMIN_TG_IDS пуст — бот не запущен');
        return;
      }
      if (config.botMode === 'webhook') {
        await bot.init();
        const whUrl = `${config.baseUrl}/telegram/webhook`;
        const opts = {};
        if (config.webhookSecret) opts.secret_token = config.webhookSecret;
        await bot.api.setWebhook(whUrl, opts);
        console.log(`[bot] webhook → ${whUrl}`);
      } else {
        await bot.api.deleteWebhook({ drop_pending_updates: false }).catch(() => {});
        bot.start({
          onStart: (info) => console.log(`[bot] polling @${info.username}`),
        });
      }
    },
  };
}
