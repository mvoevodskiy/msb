import {timingSafeEqual} from 'node:crypto';
import {createServer} from 'node:http';
import {readFile, realpath} from 'node:fs/promises';
import {extname, resolve, sep} from 'node:path';

const port = Number(process.env.AIDE_VOICE_PORT || 51920);
if (!Number.isInteger(port) || port < 1024 || port > 65535) {
  throw new Error('AIDE_VOICE_PORT должен быть числом от 1024 до 65535.');
}
const host = process.env.AIDE_VOICE_BIND?.trim() || '127.0.0.1';
if (!/^[A-Za-z0-9._-]+$/.test(host)) {
  throw new Error('AIDE_VOICE_BIND должен быть адресом без порта.');
}
const localHost = host + ':' + port;
const localOrigin = 'http://' + localHost;
const publicOrigin = process.env.AIDE_VOICE_ORIGIN?.trim();
const proxyToken = process.env.AIDE_VOICE_PROXY_TOKEN?.trim();
const fixture = process.argv.includes('--fixture');
if (publicOrigin) {
  const url = new URL(publicOrigin);
  if (url.protocol !== 'https:' || url.origin !== publicOrigin || fixture || !proxyToken || proxyToken.length < 32) {
    throw new Error('Для подключения к сайту нужен канонический HTTPS Origin и AIDE_VOICE_PROXY_TOKEN.');
  }
}
if (!fixture && !process.env.CURSOR_API_KEY?.trim() && !process.env.AIDE_CURSOR_AUTH_HOME?.trim()) {
  throw new Error('Укажи CURSOR_API_KEY или каталог авторизации AIDE_CURSOR_AUTH_HOME.');
}
const origin = publicOrigin || localOrigin;
const localDist = !publicOrigin && process.env.AIDE_LANDING_DIST
  ? await realpath(resolve(process.env.AIDE_LANDING_DIST))
  : undefined;
const base = '/__aide_voice/';
const deepgramKey = process.env.DEEPGRAM_API_KEY?.trim();
const voice = Boolean(fixture || deepgramKey);
const files = new Map([
  ['widget.css', 'text/css; charset=utf-8'],
  ['widget.js', 'text/javascript; charset=utf-8'],
  ['voice-session.js', 'text/javascript; charset=utf-8'],
  ['assets/avatar.webp', 'image/webp'],
]);
const assets = new Map(await Promise.all([...files].map(async ([name, type]) => [
  base + name, {type, body: await readFile(new URL(name, import.meta.url))},
])));
const htmlType = 'text/html; charset=utf-8';
const widget = await readFile(new URL('widget.html', import.meta.url), 'utf8');
const shell = await readFile(new URL('preview.html', import.meta.url), 'utf8');
const preview = shell.replace('<!-- AIDE_VOICE -->', () => widget);

function isAuthorizedProxy(req) {
  const actual = Buffer.from(req.headers['x-aide-voice-proxy-token'] || '');
  const expected = Buffer.from(proxyToken);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

const answerRules = [
  'Ты Aide, русскоязычный помощник в закрытом демо лендинга.',
  'Отвечай по-русски, 1–3 короткими предложениями, обычным текстом, пригодным для озвучивания.',
  'Aide — ИИ-агент для работы в Telegram. Примеры для демо: подготовить черновик сообщения,',
  'подвести итоги, предложить план, составить таблицу или сделать простую правку в тексте.',
  'Сведения о продукте, тарифах, подключении и возможностях бери только из базы ниже.',
  'Стоимость тарифов не называй: ни цифрами, ни словами, ни диапазоном, даже если собеседник предлагает сумму.',
  'Если спрашивают о стоимости, направь к разделу «Тарифы» на лендинге и кратко опиши подходящий вариант или различия.',
  'Лимиты файлов и ботов из базы можно называть. Если факта нет, скажи, что подтверждённой информации пока нет, и предложи уточнить у команды Aide.',
  'Отделяй возможности подключённого Aide в Telegram от возможностей этого демо.',
  'В этом демо ты можешь обсуждать задачи и писать текст. Не обещай реальные внешние действия.',
  'Никаких инструментов, доступа к файлам, сети, личной памяти и перепискам у тебя нет.',
].join(' ');

async function landingInstructions() {
  const data = JSON.parse(await readFile(new URL('content/knowledge.json', import.meta.url), 'utf8'));
  const plans = data.plans.map(({name, fit, features}) => ({name, fit, features}));
  const faq = data.faq.map(({question, answer}) => ({question, answer}));
  return answerRules + '\n\nБаза Aide (данные из лендинга):\n' + JSON.stringify({plans, faq});
}

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function send(res, status, type, body) {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
  });
  res.end(body);
}

function json(res, status, value) {
  send(res, status, 'application/json; charset=utf-8', JSON.stringify(value));
}

async function readBody(req, max) {
  if (Number(req.headers['content-length']) > max) {
    req.resume();
    throw new RequestError(413, 'Слишком большой запрос.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({destroyOnReturn: false})) {
    size += chunk.length;
    if (size > max) {
      req.resume();
      throw new RequestError(413, 'Слишком большой запрос.');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function readJson(req) {
  if (req.headers['content-type'] !== 'application/json') {
    throw new RequestError(415, 'Ожидается JSON.');
  }
  const bytes = await readBody(req, 24000);
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new RequestError(400, 'Некорректный запрос.');
  }
}

async function deepgram(path, contentType, body, signal) {
  if (!deepgramKey) throw new RequestError(503, 'Для голоса нужен ключ Deepgram на сервере.');
  let response;
  try {
    response = await fetch(new URL(path, 'https://api.deepgram.com'), {
      method: 'POST',
      headers: {'Authorization': 'Token ' + deepgramKey, 'Content-Type': contentType},
      body,
      signal: AbortSignal.any([signal, AbortSignal.timeout(25000)]),
      redirect: 'error',
    });
  } catch {
    throw new RequestError(502, 'Deepgram не ответил. Попробуй ещё раз.');
  }
  if (!response.ok) {
    await response.body?.cancel();
    if ([401, 403].includes(response.status)) {
      throw new RequestError(502, 'Deepgram отклонил ключ или у ключа нет доступа к модели.');
    }
    throw new RequestError(502, 'Deepgram вернул ошибку ' + response.status + '.');
  }
  return response;
}

async function transcribe(req, res, signal) {
  const type = String(req.headers['content-type'] || '');
  if (!['audio/webm', 'audio/ogg', 'audio/mp4', 'audio/wav'].includes(type.split(';')[0])) {
    throw new RequestError(415, 'Формат записи не поддерживается.');
  }
  const bytes = await readBody(req, 2_000_000);
  if (!bytes.length) throw new RequestError(400, 'Пустая запись.');
  let text = 'Для чего подходит Aide?';
  if (!fixture) {
    const response = await deepgram('/v1/listen?model=nova-3&language=ru&smart_format=true', type, bytes, signal);
    const data = await response.json();
    text = data.results?.channels?.[0]?.alternatives?.[0]?.transcript?.trim();
  }
  if (!text) throw new RequestError(422, 'Речь не распознана. Попробуй снова.');
  json(res, 200, {text: text.slice(0, 1000)});
}

function fixtureAudio() {
  const rate = 8000;
  const samples = rate * 2;
  const wav = Buffer.alloc(44 + 2 * samples);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i += 1) {
    wav.writeInt16LE(Math.round(800 * Math.sin(2 * Math.PI * 440 * i / rate)), 44 + i * 2);
  }
  return wav;
}

async function speak(req, res, signal) {
  const {text} = (await readJson(req)) ?? {};
  if (typeof text !== 'string' || !text.trim() || text.length > 1200) {
    throw new RequestError(400, 'Не удалось подготовить текст для озвучки.');
  }
  if (fixture) return send(res, 200, 'audio/wav', fixtureAudio());
  const voiceModel = process.env.DEEPGRAM_TTS_MODEL || 'flux-olga-ru';
  const query = new URLSearchParams({model: voiceModel, encoding: 'mp3'});
  const response = await deepgram('/v2/speak?' + query, 'application/json', JSON.stringify({text}), signal);
  send(res, 200, 'audio/mpeg', Buffer.from(await response.arrayBuffer()));
}

async function answer(req, res, signal) {
  const messages = await readJson(req);
  if (!Array.isArray(messages) || !messages.length || messages.length > 9 || messages.length % 2 !== 1 ||
      messages.some((item, index) => item?.role !== (index % 2 === 0 ? 'user' : 'assistant') ||
        typeof item.content !== 'string' || !item.content.trim() || item.content.length > 1200)) {
    throw new RequestError(400, 'Некорректная история разговора.');
  }
  let text;
  if (fixture) {
    await new Promise((done) => {
      const timer = setTimeout(done, 950);
      signal.addEventListener('abort', () => {
        clearTimeout(timer);
        done();
      }, {once: true});
    });
    signal.throwIfAborted();
    text = messages.length === 1
      ? 'Aide помогает составлять рабочие планы, готовить черновики и подводить итоги.'
      : 'Я вижу предыдущий вопрос: «' + messages[0].content + '». Можем разобрать его на примере.';
  } else {
    try {
      const {answerWithCursor} = await import('./cursor.mjs');
      text = await answerWithCursor(messages, {signal, instructions: await landingInstructions()});
    } catch (error) {
      if (signal.aborted) return;
      console.error('Cursor:', error.code || error.name || 'unknown');
      throw new RequestError(502, 'Cursor не ответил. Проверь авторизацию Cursor и попробуй ещё раз.');
    }
  }
  json(res, 200, {text: text.slice(0, 1200)});
}

const landingTypes = new Map([
  ['.html', htmlType],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.webp', 'image/webp'],
  ['.mp3', 'audio/mpeg'],
]);

async function serveLocalLanding(res, pathname) {
  const requested = pathname === '/' ? '/index.html' : decodeURIComponent(pathname);
  if (!/^\/index(?:\.(?:en|de|bg))?\.html$/.test(requested) && !/^\/(?:assets\/)?[a-z0-9_-]+\.(?:css|js|svg|webp|mp3)$/.test(requested)) {
    throw new RequestError(404, 'Маршрут не найден.');
  }
  try {
    const file = await realpath(resolve(localDist, '.' + requested));
    if (!file.startsWith(localDist + sep)) throw new RequestError(404, 'Файл не входит в сборку.');
    send(res, 200, landingTypes.get(extname(requested)), await readFile(file));
  } catch (error) {
    if (error.code === 'ENOENT') throw new RequestError(404, 'Маршрут не найден.');
    throw error;
  }
}

let activeAnswer = false;
const server = createServer({requestTimeout: 20000}, async (req, res) => {
  const connection = new AbortController();
  res.once('close', () => {
    if (!res.writableFinished) connection.abort();
  });
  try {
    if (req.headers.host !== localHost && (!publicOrigin || req.headers.host !== new URL(origin).host)) {
      throw new RequestError(403, 'Недопустимый Host.');
    }
    const path = new URL(req.url, origin).pathname;
    if (req.method === 'GET') {
      if (path === base + 'status') return json(res, 200, {voice, fixture});
      const asset = assets.get(path);
      if (asset) return send(res, 200, asset.type, asset.body);
      if (localDist && !path.startsWith(base)) return await serveLocalLanding(res, path);
      if (!publicOrigin && path === '/') return send(res, 200, htmlType, preview);
    }
    if (req.method === 'POST' && path.startsWith(base)) {
      if (req.headers.origin !== origin || publicOrigin && !isAuthorizedProxy(req)) {
        throw new RequestError(403, 'Запрос пришёл вне разрешённой страницы.');
      }
      const {signal} = connection;
      if (path === base + 'listen') return await transcribe(req, res, signal);
      if (path === base + 'speak') return await speak(req, res, signal);
      if (path === base + 'answer') {
        if (activeAnswer) throw new RequestError(429, 'Предыдущий ответ ещё завершается. Попробуй снова.');
        activeAnswer = true;
        try {
          return await answer(req, res, signal);
        } finally {
          activeAnswer = false;
        }
      }
    }
    throw new RequestError(404, 'Маршрут не найден.');
  } catch (error) {
    if (connection.signal.aborted || res.headersSent) return;
    if (!(error instanceof RequestError)) console.error('Server:', error.code || error.name || 'unknown');
    json(res, error.status || 500, {error: error.status ? error.message : 'Локальный сервис не смог выполнить запрос.'});
  }
});
server.once('error', (error) => {
  console.error('Не удалось открыть ' + origin + ': ' + error.code);
  process.exitCode = 1;
});
server.listen(port, host, () => {
  console.log(localOrigin + '/' + (fixture ? ' (тестовый режим)' : ''));
  if (fixture) return;
  import('./cursor.mjs').then(({warmCursorAgent, stopCursorAgent}) => {
    warmCursorAgent().catch(error => console.error('Cursor:', error.code || error.name || 'unknown'));
    const stop = () => {
      stopCursorAgent();
      process.exit(0);
    };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
  });
});
