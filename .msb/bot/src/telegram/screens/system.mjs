import profile from '../../../shared/profile.cjs';
/**
 * Системные экраны: обновления, перезапуск, SSH, STT и Пульт.
 * Pult data readiness/root → [adapter](../../pult/status.mjs),
 * manual refresh → [route](../routes/system.mjs), [checks](../../../tests/pult-status.test.mjs).
 * Навигация: [Telegram](../README.md).
 */
import { InlineKeyboard } from 'grammy';
import { parsePultStatus } from '../../pult/status.mjs';
import { getLocalExtNotices } from '../../providers/local-ext.mjs';
import { checkOwnUpdates } from '../../updates/client.mjs';
import { escapeHtml } from '../edit.mjs';
import { BLANK } from './shared.mjs';

export function extrasScreen() {
  const notices = getLocalExtNotices();
  const disabled = notices.length
    ? `\n\nПакет выключен: ${notices.map((item) => `<code>${escapeHtml(item.id)}</code>`).join(', ')}. Он не совместим с этой версией.`
    : '';
  return {
    text: `<b>🔧 Системные</b>

🌐 <b>SSH доступ к серверу</b> — статус, локальный адрес и инструкция.
♻️ <b>Перезапустить бота</b> — нужен после обновления кода.
🎤 <b>Расшифровка голоса</b> — Deepgram / STT_COMMAND.
🖥 <b>Пульт</b> — веб-панель ботов, задач и сервера (выкл по умолчанию).
📦 <b>Обновления</b> — свой канал (не vendor создателя).
💾 <b>Резервные копии</b> — проекты, workspace и параметры ботов отдельно.
💾 <b>Хранилище мониторинга</b> — в Мониторинг → ⚙️ Настройки.${disabled}`,
    keyboard: new InlineKeyboard()
      .text('🌐 SSH доступ к серверу', 'settings:ssh')
      .row()
      .text('♻️ Перезапустить бота', 'settings:restart')
      .row()
      .text('🎤 Расшифровка голоса: Deepgram', 'settings:stt')
      .row()
      .text('🖥 Пульт', 'settings:pult')
      .row()
      .text('📦 Обновления', 'settings:updates')
      .row()
      .text('💾 Резервные копии', 'settings:backup')
      .row()
      .text('« Назад', 'settings:back'),
  };
}

const PULT_SERVICE_STATE = Object.freeze({
  active: 'работает',
  activating: 'запускается',
  inactive: 'не работает',
  failed: 'ошибка службы',
  deactivating: 'останавливается',
  reloading: 'перезагружается',
  'not-found': 'юнит не найден',
});

/**
 * Раздел настроек Пульта: пароль, вкл/выкл, IP прослушивания, опц. бот тревог.
 * @param {object|null} pultSnap — блок pult из msb-engine
 * @param {object} cfg — { password, host, tgToken, publicUrl, sessionHours }
 * @param {string} note
 * @param {object|null} services — наблюдение веб-службы и сборщика в systemd
 */
export function pultScreen(pultSnap = null, cfg = {}, note = '', services = null) {
  const p = parsePultStatus(pultSnap);
  const installed = p.installed;
  const on = p.enabled;
  const active = p.active;
  let status;
  if (!p.known) status = services ? 'управление через системную службу не подтверждено'
    : 'нет данных от системной службы — нажми «Обновить»';
  else if (!installed) status = `полная установка Пульта не найдена (${p.root}) — проверь ядро и службы`;
  else if (on && active) status = 'включён, службы работают';
  else if (on) status = 'включён, но службы не active — journalctl -u pult-web';
  else status = 'выключен';

  const serviceLines = !p.known && services
    ? `\nВеб-служба: ${PULT_SERVICE_STATE[services.web] ?? 'нет данных'}\nСборщик: ${PULT_SERVICE_STATE[services.collector] ?? 'нет данных'}`
    : '';
  const password = cfg.password ? 'задан' : 'не задан';
  const host = cfg.host || '127.0.0.1';
  const hostLabel =
    host === '0.0.0.0' || host === '::'
      ? 'все интерфейсы (0.0.0.0)'
      : host === '127.0.0.1' || host === '::1'
        ? 'только localhost'
        : host;
  const tg = cfg.tgToken ? 'задан' : 'нет (необязателен)';
  const url = cfg.publicUrl || process.env.PULT_PUBLIC_URL || 'http://127.0.0.1:8791';
  const sessionHours = Number(cfg.sessionHours) > 0 ? Number(cfg.sessionHours) : 4;

  const kb = new InlineKeyboard();
  if (installed) {
    if (on) kb.text('⏸ Выключить', 'settings:pult:off').row();
    else kb.text('▶️ Включить', 'settings:pult:on').row();
  }
  kb.text('🔑 Пароль', 'settings:pult:password').row();
  kb.text('🌐 Адрес прослушивания', 'settings:pult:listen').row();
  kb.text(`⏱ Сессия: ${sessionHours} ч`, 'settings:pult:session').row();
  kb.text('🤖 Бот тревог (опц.)', 'settings:pult:tg-token').row();
  kb.text('🔗 Публичный URL', 'settings:pult:url').row();
  kb.text('🔄 Обновить', 'settings:pult:refresh').row();
  kb.text('« Назад', 'settings:extras');

  return {
    text: `<b>🖥 Пульт</b>

Веб-панель ботов, задач и сервера. Открывается командой <code>/pult</code> из любого бота.
Mini App — вход по подписи Telegram; веб-ссылка — одноразовая (билет сгорает при любом переходе).

Статус: <b>${escapeHtml(status)}</b>${serviceLines}
Пароль: <b>${escapeHtml(password)}</b>
Слушает: <b>${escapeHtml(hostLabel)}</b> (<code>${escapeHtml(host)}</code>)
Сессия браузера: <b>${sessionHours} ч</b>
Бот тревог/сводки: <b>${escapeHtml(tg)}</b>
Публичный URL: <code>${escapeHtml(url)}</code>
${note ? `\n${note}` : ''}
${BLANK}`,
    keyboard: kb,
  };
}

export function pultListenScreen(currentHost = '127.0.0.1') {
  return {
    text: `<b>🌐 Адрес прослушивания Пульта</b>

Сейчас: <code>${escapeHtml(currentHost)}</code>

• <b>localhost</b> — только с этой машины
• <b>все интерфейсы</b> — LAN / nginx на том же хосте
• <b>свой IP</b> — конкретный адрес сетевого интерфейса
${BLANK}`,
    keyboard: new InlineKeyboard()
      .text('🔒 localhost', 'settings:pult:listen:set:127.0.0.1')
      .row()
      .text('🌐 Все (0.0.0.0)', 'settings:pult:listen:set:0.0.0.0')
      .row()
      .text('✏️ Свой IP', 'settings:pult:listen:custom')
      .row()
      .text('« Назад', 'settings:pult'),
  };
}

export async function updatesScreen(note = '') {
  const st = await checkOwnUpdates();
  const keyboard = new InlineKeyboard();
  if (st.update_available) keyboard.text('📦 Установить', 'settings:updates:apply').row();
  keyboard.text('🔄 Проверить', 'settings:updates').row().text('« Назад', 'settings:extras');
  const pending = st.status === 'unconfigured' || st.status === 'empty'
    ? 'Установка обновлений через меню пока не реализована.'
    : '';
  return {
    text: `<b>📦 Обновления</b>

Vendor-канал создателя закрытого ядра <b>отключён</b>.

Свой сервис: <code>${profile.profileEnvKey('MSB_OWN_UPDATES_URL')}</code>
Статус: ${escapeHtml(st.message)}
${pending ? `${pending}\n` : ''}${note ? `${escapeHtml(note)}\n` : ''}${BLANK}`,
    keyboard,
  };
}

export function restartConfirmScreen() {
  return {
    text: 'Перезапустить процесс бота? Активный ход будет прерван.',
    keyboard: new InlineKeyboard()
      .text('✅ Перезапустить', 'settings:restart:do')
      .text('Отмена', 'settings:extras'),
  };
}

export function sshUnavailableScreen() {
  return {
    text: `<b>🔐 SSH доступ к серверу</b>

⚠️ Не удалось получить статус (constructor API недоступен в open-core без хаба).

На боксе с обвязкой открой тот же экран через overlay — локальный SSH IP там уже есть.
${BLANK}`,
    keyboard: new InlineKeyboard()
      .text('🔄 Обновить', 'settings:ssh')
      .row()
      .text('« Назад', 'settings:extras'),
  };
}

export function sttScreen() {
  return {
    text: `<b>🎤 Расшифровка голоса</b>

Провайдер: Deepgram / <code>STT_COMMAND</code>. Ключ — в «Переменные окружения».
${BLANK}`,
    keyboard: new InlineKeyboard().text('« Назад', 'settings:extras'),
  };
}
