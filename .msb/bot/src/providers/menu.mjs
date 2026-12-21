import {cursorEfforts} from './model-select.mjs';
import profile from '../../shared/profile.cjs';
import { VISIBLE_PERMISSION_MODES } from '../../shared/permission-modes.mjs';
import os from 'node:os';
import { PROVIDERS, getProvider, providerButtonLabel } from './providers.mjs';
import { configuredMap } from './env.mjs';
import { loadStore, providerDisabled } from './store.mjs';
import {
  listModelsForProvider,
  resolveDisplayedModel,
  modelLabel,
  providerTitle,
} from './models-catalog.mjs';
import { readCodexProfileConfig, resolveSelectedCodexProfileDir } from '../../shared/codex-profile.mjs';
import { readBotState } from './paths.mjs';

/** Из «🔌 Подключение» всегда назад в настройки, не в «Агент → Модель». */
const BACK = 'menu:settings';

const PERM_LABELS = {
  auto: 'без спроса',
  smart: 'auto',
  control: 'с подтверждением',
  plan: 'сначала план',
};

const EFFORT_LABELS = {
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
};

function esc(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function btn(text, callback_data) {
  return { text, callback_data };
}

function keyboard(rows) {
  return { inline_keyboard: rows };
}

export { writeBotPermissionMode } from './integration/actions.mjs';

async function currentPreferences(providerId, store, env, home, state) {
  const profileDir = providerId === 'codex'
    ? await resolveSelectedCodexProfileDir(state ?? await readBotState(env, home), env, home).catch(() => null)
    : null;
  const native = profileDir ? await readCodexProfileConfig(profileDir).catch(() => null) : null;
  const savedEffort = store.efforts?.[providerId];
  const effortId = (typeof savedEffort === 'string' ? savedEffort.trim() : '') || native?.modelReasoningEffort || null;
  return { profileDir, modelId: resolveDisplayedModel(providerId, store.models?.[providerId], native?.model), effortId };
}

export function providerSupportsEffort(providerId) {
  return providerId === 'codex' || providerId === 'cursor';
}

export async function buildConnMenu(env = process.env, home, back = BACK) {
  const store = await loadStore(env, home);
  const configured = await configuredMap(env, home);
  const active = getProvider(store.active);
  const state = await readBotState(env, home);
  const engine = state?.engine === 'oc' && !providerDisabled(store, 'openclaw')
    ? 'OpenClaw'
    : active && !providerDisabled(store, active.id) ? active.title : 'никого';

  const lines = [
    '<b>🔌 Подключение</b>',
    '',
    `Сейчас отвечает: <b>${esc(engine)}</b>.`,
    '',
    'Выбери подключение или настрой авторизацию ниже.',
    'Cursor/Qwen — ключ в .env; Codex — ChatGPT login в ~/.codex (без секрета в Telegram).',
    'OpenAI-совместимый — ключ + URL + имя модели (OpenRouter, Groq, локальный endpoint…).',
    '',
    'Память и файлы общие; при возврате к подключению продолжается его прежняя беседа.',
    '⠀',
  ];

  const rows = [];
  const order = ['claude', 'codex', 'cursor', 'grok', 'qwen', 'openai'];
  for (const id of order) {
    const p = getProvider(id);
    if (providerDisabled(store, id)) {
      rows.push([btn(`▶️ ${p.title}`, `ext:conn:on:${id}`)]);
      continue;
    }
    const isActive = p.id === store.active;
    const has = !!configured[p.id];
    const row = [
      btn(providerButtonLabel(p, { active: isActive, configured: has }), `ext:conn:set:${p.id}`),
    ];
    if (p.authViaStock) {
      row.push(btn(has ? '🔑 Новый токен' : '🔑 Токен', 'settings:auth:switch-sub'));
    } else if (p.authViaNative) {
      row.push(btn('🔐 Вход', `ext:auth:${p.id}`));
    } else if (p.authViaWizard || p.id === 'openai') {
      row.push(btn(has ? '⚙️ Заново' : '⚙️ Настроить', `ext:auth:${p.id}`));
    } else {
      row.push(btn(has ? '🔑 Новый ключ' : '🔑 Ключ', `ext:auth:${p.id}`));
    }
    row.push(btn('⏸', `ext:conn:off:${id}`));
    rows.push(row);
  }
  rows.push(providerDisabled(store, 'openclaw')
    ? [btn('▶️ OpenClaw', 'ext:conn:on:openclaw')]
    : [btn('🦞 OpenClaw', 'settings:engine:set:oc'), btn('⏸', 'ext:conn:off:openclaw')]);
  rows.push([btn('❓ Что выбрать', 'settings:auth:help')]);
  rows.push([btn('« Назад', back)]);

  return { text: lines.join('\n'), keyboard: keyboard(rows), active: store.active, configured };
}

export function openaiCompatPrompt(step = 'key', draft = {}, entry = 'settings:auth') {
  const back = keyboard([[btn('« Назад', entry)]]);
  if (step === 'url') {
    return {
      text:
        '🌐 <b>OpenAI-совместимый · URL</b>\n\n' +
        'Пришли base URL API одним сообщением (обычно оканчивается на <code>/v1</code>).\n\n' +
        'Примеры:\n' +
        '• <code>https://openrouter.ai/api/v1</code>\n' +
        '• <code>https://api.openai.com/v1</code>\n' +
        '• <code>http://127.0.0.1:11434/v1</code>\n\n' +
        'Отмена: « Назад.',
      keyboard: back,
      step: 'url',
      draft,
    };
  }
  if (step === 'model') {
    return {
      text:
        '🌐 <b>OpenAI-совместимый · модель</b>\n\n' +
        `URL: <code>${esc(draft.baseUrl || '—')}</code>\n\n` +
        'Пришли имя модели одним сообщением — как его ждёт endpoint.\n\n' +
        'Примеры: <code>openai/gpt-4.1-mini</code>, <code>deepseek/deepseek-chat</code>, <code>llama3.2</code>\n\n' +
        'Отмена: « Назад.',
      keyboard: back,
      step: 'model',
      draft,
    };
  }
  return {
    text:
      '🌐 <b>OpenAI-совместимый · ключ</b>\n\n' +
      'Три шага: ключ → URL → имя модели. Это станет основным каналом бота.\n\n' +
      'Пришли API-ключ одним сообщением. Я сразу удалю его из чата.\n\n' +
      'Отмена: « Назад.',
    keyboard: back,
    step: 'key',
    draft,
  };
}

export function authPrompt(providerId, entry = 'settings:auth') {
  const p = getProvider(providerId);
  if (!p) return null;
  if (p.id === 'openai' || p.authViaWizard) {
    return openaiCompatPrompt('key', {}, entry);
  }
  if (p.authViaNative) {
    const loginLine =
      p.id === 'codex' ? 'штатный ChatGPT login (device code)'
        : p.id === 'cursor' ? 'штатный вход Cursor (ссылка в браузере)'
          : p.id === 'grok' ? 'штатный вход Grok Build (device code)'
            : 'штатный вход CLI';
    return {
      text:
        `${p.icon} <b>${esc(p.title)} · вход</b>\n\n` +
        `Секрет в Telegram не присылай.\n` +
        `Бот поставит CLI (если нужно) и запустит ${loginLine}.\n\n` +
        `${esc(p.hint)}\n\n` +
        'Отмена: « Назад.',
      keyboard: keyboard([[btn('« Назад', entry)]]),
      nativeLogin: true,
    };
  }
  return {
    text:
      `${p.icon} <b>${esc(p.title)} · ключ</b>\n\n` +
      `Пришли ключ одним сообщением. Я сразу удалю его из чата и сохраню в .env бота.\n\n` +
      `${esc(p.hint)}\n\n` +
      'Отмена: « Назад.',
    keyboard: keyboard([[btn('« Назад', entry)]]),
  };
}

export function switchedText(providerId) {
  const p = getProvider(providerId);
  return `✔ Агент теперь на ${p ? `${p.icon} ${p.title}` : providerId}.`;
}

export function savedKeyText(providerId) {
  const p = getProvider(providerId);
  return `✔ Ключ ${p ? p.title : providerId} сохранён. Можно выбрать его в «🔌 Подключение».`;
}

export function codexLoginGuide({ url, code } = {}) {
  const lines = [
    '🧠 <b>Codex · вход ChatGPT</b>',
    '',
    'Открой ссылку на устройстве с браузером и подтверди вход владельцем.',
  ];
  if (url) lines.push('', `Ссылка: ${esc(url)}`);
  if (code) lines.push(`Код: <code>${esc(code)}</code>`);
  if (!url && !code) {
    lines.push(
      '',
      'Если ссылка не пришла — на сервере пользователя бота выполни <code>codex login --device-auth</code> или <code>codex login</code>.',
      'После появления ~/.codex/auth.json вернись в «🔌 Подключение» и выбери Codex.',
    );
  } else {
    lines.push('', 'Жду подтверждения входа… Движок переключу только после успешной авторизации.');
  }
  return lines.join('\n');
}

export function cursorLoginGuide({ url } = {}) {
  const lines = [
    '🖱 <b>Cursor · вход</b>',
    '',
    'Прежний локальный вход сброшен. Открой ссылку на устройстве с браузером и войди в аккаунт Cursor (подписка).',
  ];
  if (url) lines.push('', `Ссылка: ${esc(url)}`);
  if (!url) {
    lines.push(
      '',
      'Если ссылка не пришла — на сервере выполни <code>agent logout</code>, затем <code>NO_OPEN_BROWSER=1 agent login</code>.',
      'После входа вернись в «🔌 Подключение» и выбери Cursor.',
    );
  } else {
    lines.push('', 'Жду подтверждения входа… Движок переключу только после успешной авторизации.');
  }
  return lines.join('\n');
}

export function grokLoginGuide({ url, code } = {}) {
  const lines = [
    '⚡ <b>Grok Build · вход</b>',
    '',
    'Прежний локальный вход сброшен. Открой ссылку на устройстве с браузером, введи код и подтверди вход (подписка SuperGrok / X Premium+).',
  ];
  if (url) lines.push('', `Ссылка: ${esc(url)}`);
  if (code) lines.push(`Код: <code>${esc(code)}</code>`);
  if (!url && !code) {
    lines.push(
      '',
      'Если ссылка не пришла — на сервере выполни <code>grok logout</code>, затем <code>grok login --device-auth</code>.',
      'После появления ~/.grok/auth.json вернись в «🔌 Подключение» и выбери Grok Build.',
    );
  } else {
    lines.push('', 'Жду подтверждения входа… Движок переключу только после успешной авторизации.');
  }
  return lines.join('\n');
}

/**
 * Экран «🧠 Модель» для активного Cursor/Codex/Qwen — без текстов про Claude.
 */
export async function buildModelMenu(env = process.env, home) {
  const store = await loadStore(env, home);
  const providerId = store.active || 'claude';
  const p = getProvider(providerId);
  if (!p || p.id === 'claude') return null;

  const { modelId: current, profileDir } = await currentPreferences(providerId, store, env, home);
  const models = await listModelsForProvider(providerId, env, home, profileDir);
  const title = providerTitle(providerId);

  const lines = [
    `<b>🧠 Модель</b> · ${esc(title)}`,
    '',
    `Сейчас отвечает <b>${esc(title)}</b>, модель: <b>${esc(modelLabel(providerId, current) || current || '—')}</b>.`,
    '',
    providerId === 'openai'
      ? 'Укажи имя модели, доступной на этом сервере.'
      : 'Выбери модель этого провайдера.',
    '',
    providerId === 'codex'
      ? '<i>Смена модели сохраняет текущую сессию.</i>'
      : providerId === 'openai'
        ? '<i>Смена модели сохраняет URL/ключ; новая беседа начнётся с следующего хода.</i>'
        : '<i>Смена модели начнёт новую беседу у CLI-провайдера.</i>',
  ];

  const rows = [];
  for (const m of models) {
    const mark = m.id === current ? ' ✓' : '';
    rows.push([btn(`${m.label}${mark}`, `ext:model:set:${m.id}`)]);
  }
  const fallbacks = store.fallbacks?.[providerId] || [];
  lines.push('', fallbacks.length
    ? 'Запасные, если модель недоступна: <b>' + esc(fallbacks.join(' → ')) + '</b>.'
    : 'Запасные модели не заданы: при недоступности выберу доступную из списка агента.');
  rows.push([btn('↪️ Запасные модели', 'ext:model:fb')]);
  if (providerId === 'openai') {
    rows.push([btn('✏️ Своя модель', 'ext:model:custom:openai')]);
  } else if (!models.length) {
    lines.push('', 'Список моделей пуст — проверь CLI провайдера.');
  }
  rows.push([btn('« Назад', 'menu:agent')]);

  return {
    text: lines.join('\n'),
    keyboard: keyboard(rows),
    providerId,
    current,
    models,
  };
}

/** «↪️ Запасные модели»: порядок замены, если выбранная модель сейчас недоступна. */
export async function buildFallbackMenu(env = process.env, home) {
  const store = await loadStore(env, home);
  const providerId = store.active || 'claude';
  const p = getProvider(providerId);
  if (!p || p.id === 'claude') return null;
  const { profileDir } = await currentPreferences(providerId, store, env, home);
  const models = await listModelsForProvider(providerId, env, home, profileDir);
  const order = store.fallbacks?.[providerId] || [];
  const lines = [
    '<b>↪️ Запасные модели</b> · ' + esc(providerTitle(providerId)),
    '',
    'Если выбранная модель сейчас недоступна (лимит, тариф, сбой), ход пойдёт на первую доступную из этого списка, и я напишу об этом одной строкой.',
    '',
    order.length ? 'Порядок: <b>' + esc(order.join(' → ')) + '</b>' : 'Порядок пуст.',
    '',
    'Нажми модель, чтобы добавить её в конец списка или убрать.',
  ];
  const rows = [];
  models.forEach((m, i) => {
    const pos = order.indexOf(m.id);
    if (('ext:model:fb:t:' + i).length > 64) return;
    rows.push([btn((pos >= 0 ? (pos + 1) + '. ' : '') + m.label, 'ext:model:fb:t:' + i)]);
  });
  if (order.length) rows.push([btn('🧹 Очистить', 'ext:model:fb:clear')]);
  rows.push([btn('« Назад', 'settings:model')]);
  return { text: lines.join('\n'), keyboard: keyboard(rows), providerId, models, order };
}

/** Add a model to the end of the order, or remove it. */
export function toggleFallback(order, id) {
  const list = Array.isArray(order) ? [...order] : [];
  const at = list.indexOf(id);
  if (at >= 0) list.splice(at, 1); else list.push(id);
  return list;
}

export function modelSwitchedText(providerId, modelId) {
  const title = providerTitle(providerId);
  return `✔ ${title}: модель <b>${esc(modelLabel(providerId, modelId) || modelId)}</b>.`;
}

/**
 * Экран «🧠 Агент» для активного Cursor/Codex/Qwen — провайдер и его модель, не Claude.
 */
export async function buildAgentMenu(env = process.env, home = env.HOME || os.homedir(), notice = '') {
  const store = await loadStore(env, home);
  const providerId = store.active || 'claude';
  const p = getProvider(providerId);
  if (!p || p.id === 'claude') return null;

  const state = await readBotState(env, home);
  const title = providerTitle(providerId);
  const { modelId, effortId } = await currentPreferences(providerId, store, env, home, state);
  const model = modelLabel(providerId, modelId) || modelId || '—';
  const perm = providerId === 'codex' ? 'полный доступ, без подтверждений' : PERM_LABELS[state.permissionMode] || PERM_LABELS.auto;

  const lines = [];
  if (notice) lines.push(notice, '');
  lines.push(
    `<b>🧠 Агент</b> · ${esc(title)}`,
    '',
    `Провайдер: <b>${esc(title)}</b>`,
    `Модель: <b>${esc(model)}</b>`,
  );
  const depths = providerId === 'cursor' ? await cursorEfforts(modelId,env,home) : null;
  const selectable = depths ? depths.length > 0 : providerSupportsEffort(providerId);
  if (selectable && effortId && (!depths || depths.includes(effortId))) lines.push(`Глубина: <b>${esc(EFFORT_LABELS[effortId] || effortId)}</b>`);
  lines.push(`Режим: <b>${esc(perm)}</b>`, `Подключение: <b>${esc(title)}</b>`, '⠀');

  const rows = [];
  if (selectable) {
    rows.push([
      btn('🧠 Модель', 'settings:model'),
      btn('💭 Глубина', 'settings:effort'),
    ]);
    rows.push([
      btn('🔐 Режим', 'settings:permmode'),
      btn('🔌 Подключение', 'settings:conn'),
    ]);
  } else {
    rows.push([
      btn('🧠 Модель', 'settings:model'),
      btn('🔐 Режим', 'settings:permmode'),
    ]);
    rows.push([btn('🔌 Подключение', 'settings:conn')]);
  }
  rows.push([btn('« Назад', 'menu:back')]);

  return {
    text: lines.join('\n'),
    keyboard: keyboard(rows),
    providerId,
    modelId,
  };
}

export async function buildEffortMenu(env = process.env, home = env.HOME || os.homedir()) {
  const store = await loadStore(env, home);
  const providerId = store.active || 'claude';
  if (!providerSupportsEffort(providerId)) {
    const title = providerTitle(providerId);
    return {
      text:
        `<b>💭 Глубина мыслей</b> · ${esc(title)}\n\n` +
        `У ${esc(title)} глубина здесь не настраивается — она задаётся самой моделью/CLI.\n\n` +
        'Выбери модель в «🧠 Модель».',
      keyboard: keyboard([
        [btn('🧠 Модель', 'settings:model')],
        [btn('« Назад', 'menu:agent')],
      ]),
      providerId,
    };
  }

  const title = providerTitle(providerId);
  const { modelId, effortId: current } = await currentPreferences(providerId, store, env, home);
  const depths = providerId === 'cursor' ? await cursorEfforts(modelId,env,home) : null;
  const levels = [
    ...(depths ? [{id:'minimal',desc:'минимальная глубина'}] : []),
    { id: 'low', desc: 'быстро, минимум раздумий' },
    { id: 'medium', desc: 'обычная глубина' },
    { id: 'high', desc: 'углублённо' },
    { id: 'xhigh', desc: 'глубже, для кода и сложных задач' },
    { id: 'max', desc: 'максимальная глубина' },
  ].filter(level=>!depths || depths.includes(level.id));

  const lines = [
    `<b>💭 Глубина мыслей</b> · ${esc(title)}`,
    '',
    `Провайдер: <b>${esc(title)}</b>`,
    `Модель: <b>${esc(modelLabel(providerId, modelId) || modelId || '—')}</b>`,
    '',
    depths ? (depths.length ? 'Выбери вариант модели Cursor.' : 'У текущей модели нет доступных вариантов глубины.') :
    'Насколько глубоко Codex обдумывает ответ (`model_reasoning_effort`).',
    '',
    ...levels.map((z) => `<b>${z.id}</b>: ${z.desc}`),
    '',
    `<b>Сейчас:</b> ${esc((!depths || depths.includes(current)) && current || 'по умолчанию CLI')}`,
  ];

  const row = [];
  const rows = [];
  for (const z of levels) {
    row.push(btn(`${z.id}${z.id === current ? ' ✓' : ''}`, `ext:effort:set:${z.id}`));
    if (row.length === 2) {
      rows.push([...row]);
      row.length = 0;
    }
  }
  if (row.length) rows.push([...row]);
  rows.push([btn('« Назад', 'menu:agent')]);

  return { text: lines.join('\n'), keyboard: keyboard(rows), providerId, current };
}

export async function buildPermModeMenu(env = process.env, home = env.HOME || os.homedir()) {
  const store = await loadStore(env, home);
  const providerId = store.active || 'claude';
  if (!providerId || providerId === 'claude') return null;

  const title = providerTitle(providerId);
  const state = await readBotState(env, home);
  const current = state.permissionMode || 'auto';
  const { modelId } = await currentPreferences(providerId, store, env, home, state);
  const modes = VISIBLE_PERMISSION_MODES;

  const lines = [
    `<b>🔐 Режим работы</b> · ${esc(title)}`,
    '',
    `Провайдер: <b>${esc(title)}</b>`,
    `Модель: <b>${esc(modelLabel(providerId, modelId) || modelId || '—')}</b>`,
    '',
    ...modes.map((m) => `<b>${esc(m.label)}</b>: ${esc(m.desc)}`),
    '',
    `<b>${providerId === 'codex' ? 'Сохранённая настройка' : 'Сейчас'}:</b> ${esc(PERM_LABELS[current] || current)}`,
    ...(providerId === 'codex' ? ['', 'Фактические права Codex: полный доступ, без подтверждений. Эта настройка интерфейса их не меняет.'] : []),
  ];

  const rows = modes.map((m) => [
    btn(`${m.label}${m.id === current ? ' ✓' : ''}`, `ext:permmode:set:${m.id}`),
  ]);
  rows.push([btn('« Назад', 'menu:agent')]);
  return { text: lines.join('\n'), keyboard: keyboard(rows), providerId };
}

/**
 * Экран «Локальный SSH IP» — обход constructor SSH на внешний vps_ip.
 */
export async function buildLocalSshMenu(env = process.env) {
  const { getLocalSshHost } = await import('./local-ssh.mjs');
  const host = getLocalSshHost(env);
  const lines = [
    '<b>🖧 Локальный SSH IP</b>',
    '',
    'Конструктор для списка ботов и SSH-ключей подключается к серверу по <b>внешнему</b> IP из карточки клиента.',
    'Если бот во внутренней сети и :22 снаружи не проброшен — эти экраны падают.',
    '',
    host
      ? `Сейчас локальный адрес: <code>${esc(host)}</code>\nСтатус SSH читается <b>на этой машине</b>, без подключения с хаба.`
      : 'Сейчас не задан — используется только конструктор (внешний IP).',
    '',
    `Укажи IPv4/hostname этой машины в LAN (например <code>${profile.resolveProfile(env).lanExample}</code> или <code>127.0.0.1</code>).`,
    `Переменная: <code>${profile.profileEnvKey('MSB_LOCAL_SSH_HOST', env)}</code> (её же можно задать в «🔑 Переменные окружения»).`,
  ];
  const rows = [[btn(host ? '✏️ Изменить' : '➕ Указать IP', 'ext:ssh:local:edit')]];
  if (host) rows.push([btn('🗑 Сбросить', 'ext:ssh:local:clear')]);
  rows.push([btn('« Назад', 'settings:ssh')]);
  return { text: lines.join('\n'), keyboard: keyboard(rows) };
}

export function localSshPrompt(env = process.env) {
  return {
    text:
      '<b>🖧 Локальный SSH IP</b>\n\n' +
      'Пришли IPv4 или hostname одной строкой.\n' +
      `Примеры: <code>${profile.resolveProfile(env).lanExample}</code>, <code>127.0.0.1</code>\n\n` +
      'После сохранения статус SSH читается локально. Управление ключами и firewall в этом меню пока недоступно.',
    keyboard: keyboard([[btn('✖️ Отмена', 'ext:ssh:local')]]),
  };
}
