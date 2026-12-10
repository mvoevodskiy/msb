import {createVoiceSession} from './voice-session.js';

const root = document.getElementById('aide-voice');
const find = (name) => root.querySelector('.av-' + name);
const launcher = find('launch');
const panel = find('panel');
const feed = find('feed');
const form = find('actions');
const composer = find('composer');
const input = find('input');
const send = find('send');
const call = find('call');
const inputMute = find('input-mute');
const callTimer = find('timer');
const mic = find('mic');
const stop = find('stop');
const replay = find('replay');
const close = find('close');
const sound = find('sound');
const expand = find('expand');
const reset = find('reset');
const audio = find('audio');
const status = find('status');
const wave = find('wave');
const bars = [...wave.children];
const modeButtons = [...find('modes').querySelectorAll('button')];
const intro = feed.firstElementChild.textContent;
const recordingType = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4']
  .find((type) => window.MediaRecorder?.isTypeSupported(type));
const labels = {
  idle: 'Aide готов к разговору',
  connecting: 'Подключаю микрофон',
  listening: 'Я слушаю',
  recording: 'Записываю реплику',
  muted: 'Микрофон выключен',
  thinking: 'Aide готовит ответ',
  speaking: 'Aide отвечает',
};

let service;
let mode = 'voice';
let phase = 'idle';
let session;
let startedAt;
let timer;
let inputMuted = false;
let pendingMic;
let recording;
let controller;
let synthesis;
let pendingReply;
let soundEnabled = true;
let soundUrl;
let awaitingPlayback = false;
let expanded = false;
let inertElements = [];
let history = [];

function append(role, text) {
  const item = document.createElement('p');
  item.className = role === 'user' ? 'av-bubble av-user' : 'av-bubble';
  item.textContent = text;
  feed.append(item);
  feed.scrollTop = feed.scrollHeight;
  return item;
}

function readyMessage() {
  if (!service) return 'Проверяю подключение…';
  if (service.failed) return 'Локальный сервис недоступен.';
  if (!recordingType) return 'Этот браузер поддерживает текстовый чат.';
  if (!service.voice) return '';
  if (service.fixture) return 'Тестовый режим с подставными ответами.';
  return mode === 'voice'
    ? 'Нажми зелёную трубку и говори обычными фразами.'
    : 'Напиши вопрос или отправь голосовое.';
}

function setButton(button, icon, label) {
  button.querySelector('use').setAttribute('href', '#av-i-' + icon);
  if (label) {
    button.setAttribute('aria-label', label);
    button.title = label;
  }
}

function update(message, state = phase) {
  phase = state;
  root.dataset.state = state;
  root.dataset.mode = mode;
  status.textContent = message;
  find('presence-label').textContent = labels[state];
  const chat = mode === 'chat';
  const busy = Boolean(controller || recording || pendingMic);
  const hasMicrophone = Boolean(service?.voice && recordingType && navigator.mediaDevices?.getUserMedia);
  composer.hidden = !chat;
  mic.hidden = !chat;
  call.hidden = chat;
  call.disabled = !hasMicrophone;
  call.toggleAttribute('data-active', Boolean(session));
  setButton(call, session ? 'hangup' : 'phone', session ? 'Завершить разговор' : 'Начать разговор');
  inputMute.hidden = chat;
  inputMute.disabled = !startedAt;
  inputMute.setAttribute('aria-pressed', String(!inputMuted));
  setButton(inputMute, inputMuted ? 'mic-off' : 'mic');
  inputMute.title = inputMuted ? 'Включить микрофон' : 'Выключить микрофон';
  callTimer.hidden = !startedAt;
  input.disabled = busy;
  send.disabled = busy || !service || Boolean(service.failed);
  mic.disabled = !hasMicrophone || Boolean(controller || pendingMic);
  setButton(mic, recording ? 'send' : 'mic', recording ? 'Отправить запись' : 'Записать голос');
  setButton(stop, 'stop', recording || pendingMic ? 'Отменить запись' : 'Прервать ответ');
  stop.hidden = !busy && !awaitingPlayback && (audio.paused || audio.ended);
  replay.hidden = !soundUrl || !soundEnabled || !stop.hidden;
  wave.hidden = !['listening', 'recording'].includes(state);
}

function setLevel(level) {
  root.style.setProperty('--av-voice-level', String(level));
  bars.forEach((bar, i) => {
    const centerWeight = 1 - Math.abs(i - 6) / 8;
    const variation = .55 + .45 * Math.abs(Math.sin(i * 1.7 + performance.now() / 145));
    bar.style.setProperty('--av-bar', String(.11 + .89 * level * centerWeight * variation));
  });
}

function setExpanded(value) {
  expanded = value;
  root.toggleAttribute('data-expanded', value);
  expand.setAttribute('aria-label', value ? 'Выйти из полноэкранного режима' : 'Развернуть на весь экран');
  expand.title = expand.getAttribute('aria-label');
  expand.textContent = value ? '⤡' : '⤢';
  if (value) {
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    inertElements = [...document.body.children].filter((item) => item !== root && !item.inert);
    inertElements.forEach((item) => { item.inert = true; });
  } else {
    panel.removeAttribute('aria-modal');
    panel.removeAttribute('role');
    inertElements.forEach((item) => { item.inert = false; });
    inertElements = [];
  }
  feed.scrollTop = feed.scrollHeight;
  expand.focus();
}

function toggle(open) {
  if (!open) {
    if (expanded) setExpanded(false);
    if (session || recording || pendingMic) endConversation();
  }
  panel.hidden = !open;
  panel.setAttribute('aria-hidden', String(!open));
  launcher.setAttribute('aria-expanded', String(open));
  if (open) (mode === 'chat' && !input.disabled ? input : call.disabled ? modeButtons[0] : call).focus();
  else launcher.focus();
}

function clearSound() {
  awaitingPlayback = false;
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  audio.hidden = true;
  if (soundUrl) URL.revokeObjectURL(soundUrl);
  soundUrl = undefined;
}

function cancelRequest() {
  pendingReply = undefined;
  controller?.abort();
  controller = undefined;
  pendingMic = undefined;
  if (recording) {
    const {media, stream, timer} = recording;
    recording = undefined;
    clearTimeout(timer);
    if (media.state === 'recording') media.stop();
    stream.getTracks().forEach((track) => track.stop());
  }
  clearSound();
}

function endConversation() {
  const current = session;
  session = undefined;
  current?.close();
  clearInterval(timer);
  startedAt = undefined;
  inputMuted = false;
  cancelRequest();
  update(readyMessage(), 'idle');
}

function resumeListening(notice) {
  if (controller || awaitingPlayback || !audio.paused && !audio.ended) return;
  if (session && inputMuted) update('Микрофон выключен. Включи его, чтобы продолжить.', 'muted');
  else if (session) {
    session.listen();
    if (typeof notice === 'string') update(notice, 'listening');
  }
  else update(readyMessage(), 'idle');
}

async function request(path, body, type, signal) {
  const res = await fetch('/__aide_voice/' + path, {
    method: 'POST', headers: {'Content-Type': type}, body, signal,
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    const error = new Error(data.error || 'Локальный сервис не ответил. Попробуй ещё раз.');
    error.status = res.status;
    throw error;
  }
  return path === 'speak' ? res.blob() : res.json();
}

function revealReply() {
  const reveal = pendingReply;
  pendingReply = undefined;
  reveal?.();
}

async function playSound() {
  const url = soundUrl;
  awaitingPlayback = true;
  let timer;
  try {
    await Promise.race([
      audio.play(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Воспроизведение не началось.')), 3500);
      }),
    ]);
  } catch (error) {
    if (soundUrl === url) audio.pause();
    throw error;
  } finally {
    clearTimeout(timer);
    if (soundUrl === url) awaitingPlayback = false;
  }
}

async function conversation(text, clip) {
  clearSound();
  const current = new AbortController();
  controller = current;
  let userBubble;
  let problem;
  try {
    if (clip) {
      update('Распознаю запись…', 'thinking');
      ({text} = await request('listen', clip, clip.type, current.signal));
      current.signal.throwIfAborted();
    }
    userBubble = append('user', text);
    update('Aide готовит ответ…', 'thinking');
    const messages = [...history.slice(-8), {role: 'user', content: text}];
    const result = await request('answer', JSON.stringify(messages), 'application/json', current.signal);
    current.signal.throwIfAborted();
    pendingReply = () => {
      append('assistant', result.text);
      history = [...messages, {role: 'assistant', content: result.text}];
      userBubble = undefined;
    };
    if (clip && soundEnabled) {
      const speech = new AbortController();
      synthesis = speech;
      try {
        const signal = AbortSignal.any([current.signal, speech.signal]);
        const blob = await request('speak', JSON.stringify({text: result.text}), 'application/json', signal);
        signal.throwIfAborted();
        if (soundEnabled) {
          soundUrl = URL.createObjectURL(blob);
          audio.src = soundUrl;
          await playSound();
        }
      } catch {
        if (!current.signal.aborted && !speech.signal.aborted) {
          problem = soundUrl ? 'Нажми ▶, чтобы послушать ответ.' : 'Озвучка недоступна. Ответ в чате.';
        }
      } finally {
        if (synthesis === speech) synthesis = undefined;
      }
    }
    current.signal.throwIfAborted();
    revealReply();
  } catch (error) {
    userBubble?.remove();
    if (!current.signal.aborted) {
      if (userBubble && !clip) input.value = text;
      problem = error.status === 422
        ? 'Речь не распознана. Попробуй ещё раз.'
        : error.message || 'Запрос прерван.';
    }
  } finally {
    if (controller === current) {
      controller = undefined;
      if (problem) {
        if (session) resumeListening(problem);
        else update(problem, 'idle');
      } else if (!awaitingPlayback && (audio.paused || audio.ended)) {
        resumeListening();
      } else {
        update(status.textContent);
      }
    }
  }
}

async function startCall() {
  clearSound();
  const current = createVoiceSession({
    mimeType: recordingType,
    onLevel: setLevel,
    onClip: (clip) => {
      if (session === current) void conversation(undefined, clip);
    },
    onStatus: (state) => {
      if (session !== current) return;
      update(state === 'recording' ? 'Записываю реплику…' : 'Я слушаю. Говори свободно.', state);
    },
    onError: () => {
      if (session !== current) return;
      endConversation();
      update('Не удалось записать звук. Проверь микрофон или переключись в чат.', 'idle');
    },
  });
  session = current;
  update('Запрашиваю доступ к микрофону…', 'connecting');
  try {
    await current.start();
    if (session !== current) return;
    startedAt = performance.now();
    callTimer.textContent = '0:00';
    timer = setInterval(() => {
      const seconds = Math.floor((performance.now() - startedAt) / 1000);
      callTimer.textContent = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
    }, 1000);
    update(status.textContent);
  } catch {
    if (session !== current) return;
    endConversation();
    update('Доступ к микрофону недоступен. В чате можно написать вопрос.', 'idle');
  }
}

async function startRecording() {
  clearSound();
  const attempt = {};
  pendingMic = attempt;
  update('Запрашиваю микрофон…', 'connecting');
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({audio: {echoCancellation: true}});
    if (pendingMic !== attempt) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    const media = new MediaRecorder(stream, {mimeType: recordingType});
    const chunks = [];
    const timer = setTimeout(() => {
      if (media.state === 'recording') media.stop();
    }, 15000);
    recording = {media, stream, timer};
    media.addEventListener('dataavailable', ({data}) => {
      if (data.size) chunks.push(data);
    });
    media.addEventListener('stop', () => {
      clearTimeout(timer);
      stream.getTracks().forEach((track) => track.stop());
      if (recording?.media !== media) return;
      recording = undefined;
      if (chunks.length) void conversation(undefined, new Blob(chunks, {type: media.mimeType}));
      else update('Пустая запись. Попробуй ещё раз.', 'idle');
    });
    media.addEventListener('error', () => {
      if (recording?.media !== media) return;
      endConversation();
      update('Запись не удалась. Попробуй ещё раз или напиши вопрос.', 'idle');
    });
    media.start();
    pendingMic = undefined;
    update('Записываю до 15 секунд. Нажми «Отправить запись», когда закончишь.', 'recording');
  } catch {
    stream?.getTracks().forEach((track) => track.stop());
    if (pendingMic === attempt) {
      endConversation();
      update('Микрофон недоступен. Можно написать вопрос.', 'idle');
    }
  }
}

launcher.addEventListener('click', () => toggle(panel.hidden));
close.addEventListener('click', () => toggle(false));
expand.addEventListener('click', () => setExpanded(!expanded));
root.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || panel.hidden) return;
  event.stopPropagation();
  if (expanded) setExpanded(false);
  else toggle(false);
});
modeButtons.forEach((button) => button.addEventListener('click', () => {
  if (mode === button.dataset.mode) return;
  mode = button.dataset.mode;
  endConversation();
  modeButtons.forEach((item) => item.setAttribute('aria-pressed', String(item === button)));
}));
sound.addEventListener('click', () => {
  soundEnabled = !soundEnabled;
  sound.setAttribute('aria-pressed', String(soundEnabled));
  sound.title = soundEnabled ? 'Выключить озвучку' : 'Включить озвучку';
  setButton(sound, soundEnabled ? 'volume' : 'volume-off');
  if (!soundEnabled && (synthesis || soundUrl)) {
    revealReply();
    synthesis?.abort();
    clearSound();
    resumeListening();
  }
  update(status.textContent);
});
form.addEventListener('submit', (event) => {
  event.preventDefault();
  const text = input.value.trim();
  if (mode !== 'chat' || !text || controller || recording || pendingMic) return;
  input.value = '';
  void conversation(text);
});
call.addEventListener('click', () => session ? endConversation() : void startCall());
inputMute.addEventListener('click', () => {
  if (!session) return;
  inputMuted = !inputMuted;
  if (inputMuted) session.pause();
  if (controller || awaitingPlayback || !audio.paused && !audio.ended) update(status.textContent);
  else resumeListening();
});
mic.addEventListener('click', () => {
  if (recording?.media.state === 'recording') recording.media.stop();
  else if (!controller && !pendingMic && !recording) void startRecording();
});
stop.addEventListener('click', () => {
  revealReply();
  cancelRequest();
  if (session) resumeListening();
  else update('Остановлено. Можно задать следующий вопрос.', 'idle');
});
reset.addEventListener('click', () => {
  endConversation();
  history = [];
  feed.replaceChildren();
  append('assistant', intro);
});
replay.addEventListener('click', async () => {
  if (!soundUrl || !soundEnabled || awaitingPlayback) return;
  try {
    const playback = playSound();
    update(status.textContent);
    await playback;
  } catch {
    const notice = 'Не удалось воспроизвести ответ.';
    if (session) resumeListening(notice);
    else update(notice, 'idle');
  }
});
audio.addEventListener('playing', () => {
  if (!soundUrl || audio.paused) return;
  awaitingPlayback = false;
  revealReply();
  session?.pause();
  update('Aide отвечает…', 'speaking');
});
audio.addEventListener('ended', resumeListening);
audio.addEventListener('error', () => {
  if (!soundUrl) return;
  revealReply();
  clearSound();
  if (!controller) {
    if (session) resumeListening('Не удалось воспроизвести ответ. Я слушаю.');
    else update('Не удалось воспроизвести ответ.', 'idle');
  }
});
audio.addEventListener('pause', () => {
  if (audio.ended || !soundUrl || awaitingPlayback) return;
  resumeListening();
});
window.addEventListener('pagehide', endConversation);

fetch('/__aide_voice/status').then((res) => res.json()).then((result) => {
  service = result;
  update(readyMessage(), 'idle');
}).catch(() => {
  service = {failed: true};
  update(readyMessage(), 'idle');
});
