/* Aide Hero: a local, scripted Telegram conversation. All copy comes from the
 * YAML boot object prepared by site/render.mjs. This module owns the single
 * playback clock, navigation, message state and the matching result document.
 * No network requests, microphone access, Telegram API or connected model. */
(() => {
  'use strict';
  const content = window.AIDE_HERO;
  if (!content?.demo) return;
  const config = content.demo;
  const {locale, ui} = content;
  const language = document.querySelector('.language-picker');
  language.addEventListener('toggle', () => {
    if (language.open) {
      for (const link of language.querySelectorAll('a')) link.hash = location.hash;
    }
  });
  function closeOutside(event) {
    if (language.open && !language.contains(event.target)) language.open = false;
  }
  document.addEventListener('pointerdown', closeOutside);
  document.addEventListener('focusin', closeOutside);
  language.addEventListener('keydown', event => {
    if (event.key === 'Escape' && language.open) {
      language.open = false;
      language.querySelector('summary').focus();
    }
  });
  window.addEventListener('pageshow', () => { language.open = false; });
  const currencies = document.querySelectorAll('[data-currency]');
  for (const button of currencies) {
    button.addEventListener('click', () => {
      const rates = JSON.parse(button.dataset.rates);
      for (const card of document.querySelectorAll('#pricing [data-tier]')) {
        const rate = rates[card.dataset.tier];
        card.querySelector('.pricing-price strong').textContent = rate.price;
        card.querySelector('a').href = rate.url;
      }
      document.getElementById('payment-methods').textContent =
        button.dataset.currency === 'RUB' ? ui.paymentMethods : ui.externalPayment;
      for (const item of currencies) item.setAttribute('aria-pressed', String(item === button));
    });
  }
  const context = new URLSearchParams(location.search);
  const selected = [...currencies].find(button => button.dataset.currency === context.get('currency'));
  if (selected) selected.click();
  function syncLinks() {
    const code = document.querySelector('[data-currency][aria-pressed="true"]')?.dataset.currency;
    for (const anchor of document.querySelectorAll('a[href^="/"]')) {
      const url = new URL(anchor.href);
      if (!/^\/(setup|refund|offer|privacy|consent)$/.test(url.pathname)) continue;
      if (code) url.searchParams.set('currency',code);
      if (context.has('plan')) url.searchParams.set('plan',context.get('plan'));
      anchor.href = url.pathname + url.search;
    }
  }
  currencies.forEach(button => button.addEventListener('click',syncLinks));
  syncLinks();
  const L = config.labels;
  const T = config.timing;
  const sound = window.createAideSound(config.assets.keyboard);
  let pauseTeam = () => {};
  let pauseOnboarding = () => {};
  function claimPlayback(owner) {
    if (owner !== 'hero') pause('interaction');
    if (owner !== 'revision') pauseRevision();
    if (owner !== 'team') pauseTeam();
    if (owner !== 'onboarding') pauseOnboarding();
    if (owner !== 'voice') stopVoice();
  }
  const voiceLeadMs = 160;
  const voiceLengthMs = s => s.voiceAudio
    ? (s.durationMs ?? s.voiceDuration.split(':').reduce((seconds, part) => seconds * 60 + Number(part), 0) * 1000)
    : 0;
  const $ = (id) => document.getElementById(id);
  const deviceClock = new Intl.DateTimeFormat(locale, {
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  let revisionClockFloor = 0;
  function updateDeviceClock() {
    const now = Date.now();
    for (const id of ['ios-time', 'revision-time']) {
      const label = $(id);
      const time = id === 'revision-time' ? Math.max(now, revisionClockFloor) : now;
      const formatted = deviceClock.format(new Date(time));
      if (label.textContent !== formatted) label.textContent = formatted;
    }
  }
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  document.addEventListener('error', event => {
    const image = event.target;
    if (!(image instanceof HTMLImageElement) || !image.closest('.hero, .revision, .team, .onboarding, #document-dialog')) return;
    const fallback = image.dataset.fallbackSrc;
    if (fallback && fallback !== image.getAttribute('src')) {
      image.src = fallback;
      image.alt = image.dataset.fallbackAlt;
      return;
    }
    image.classList.add('image-unavailable');
  }, true);
  const paths = {
    back:'<path d="m15 4-8 8 8 8"/>',
    arrow:'<path d="M4 12h15m-6-6 6 6-6 6"/>',
    signal:'<path d="M3 19v-3m5 3v-6m5 6V9m5 10V5"/>',
    play:'<path d="m7 4 13 8-13 8z"/>',
    pause:'<path d="M6 4h4v16H6zM14 4h4v16h-4z"/>',
    replay:'<path d="M4 10a8 8 0 1 1 .4 6M4 4v6h6"/>',
    send:'<path d="m4 11 16-7-7 16-2-7-7-2Zm7 2 9-9"/>',
    mic:'<rect x="8" y="2" width="8" height="13" rx="4"/><path d="M5 10v2a7 7 0 0 0 14 0v-2m-7 9v3m-4 0h8"/>',
    paperclip:'<path d="m8 16 8-9a3 3 0 0 0-4-4L3 13a5 5 0 0 0 8 7l9-10a4 4 0 0 0-6-6l-8 9a2 2 0 0 0 3 3l7-8"/>',
    file:'<path d="M6 2h8l5 5v15H5V2h1Zm8 0v6h5"/>',
    checks:'<path d="m2 12 4 4 8-9m-3 9 8-9"/>',
    sparkles:'<path d="m12 2 3 7 7 3-7 3-3 7-3-7-7-3 7-3 3-7Zm8 0v4m-2-2h4M3 18v4m-2-2h4"/>',
    text:'<path d="M4 5h16M4 10h16M4 15h11M4 20h8"/>',
    image:'<rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8" cy="8" r="1.5"/><path d="m3 17 6-6 5 5 3-3 4 4"/>',
    code:'<path d="m7 5-6 7 6 7m10-14 6 7-6 7M14 2l-4 20"/>',
    tools:'<path d="M14 5a6 6 0 0 0-7 8L2 18a3 3 0 0 0 4 4l6-6a6 6 0 0 0 7-8l-4 4-4-4 4-4"/>',
    pencil:'<path d="m4 16 12-12 4 4L8 20l-6 2 2-6Zm9-9 4 4"/>',
    message:'<path d="M21 11a9 9 0 0 1-13 8l-6 3 2-6a9 9 0 1 1 17-5Z"/>',
    link:'<path d="m10 14 4-4m-6 6-2 2a4 4 0 0 1-6-6l6-6a4 4 0 0 1 6 0m0 2 2-2a4 4 0 0 1 6 6l-6 6a4 4 0 0 1-6 0" transform="translate(2 0)"/>',
    expand:'<path d="M14 3h7v7m0-7-9 9M10 4H4v16h16v-6"/>',
    close:'<path d="m5 5 14 14M5 19 19 5"/>',
    search:'<circle cx="10" cy="10" r="7"/><path d="m16 16 5 5"/>',
    more:'<circle cx="12" cy="5" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="12" cy="19" r="1"/>',
    pin:'<path d="m8 3 9 1-2 6 4 4-6 1-5 7 1-8-5-3 5-2-1-6Z"/>',
    user:'<circle cx="12" cy="8" r="4"/><path d="M4 22v-3a8 8 0 0 1 16 0v3"/>',
    call:'<path d="M4 3h5l2 6-4 2a13 13 0 0 0 6 6l2-4 6 2v5c-9 5-23-9-17-17Z"/>',
    settings:'<path d="m9 3 1-2h4l1 2 3 1 3 3-1 3 1 3-2 4-3 1-2 3h-4l-1-3-3-1-3-3 1-3-1-3 3-3 3-1Z"/><circle cx="12" cy="11" r="3"/>',
    agent:'<rect x="3" y="6" width="18" height="14" rx="5"/><rect x="6.5" y="9.5" width="11" height="7" rx="3"/><path d="M12 6V3m-3 10v.5m6-.5v.5M1 12v3m22-3v3"/>',
    rocket:'<path d="M9 15c3-8 7-11 12-12 0 5-4 10-11 13l-1-1Zm1-5-4 .5-3 4 5-.5m6 0-.5 4-4 3 .5-5M7 17c-1.7.3-3 1.7-3 4 2.3 0 3.7-1.3 4-3"/><circle cx="16" cy="8" r="1.5"/>',
    layers:'<path d="m12 3 9 5-9 5-9-5 9-5Zm9 9-9 5-9-5m18 4-9 5-9-5"/>',
    download:'<path d="M12 3v12m-4-4 4 4 4-4M4 16v4h16v-4"/>',
    clock:'<circle cx="12" cy="12" r="9"/><path d="M12 6v6l4 2"/>'
  };
  const icon = name => `<svg viewBox="0 0 24 24" aria-hidden="true">${paths[name] || paths.message}</svg>`;
  document.querySelectorAll('[data-icon]').forEach(node => { node.innerHTML = icon(node.dataset.icon); });
  const main = document.querySelector('.hero');
  const phoneContent = $('phone-content');
  const composer = $('composer');
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const scenarios = new Map(config.scenarios.map(s => [s.id, s]));
  const bots = new Map(config.bots.map(b => [b.id, b]));
  let scenarioId = scenarios.has(config.initialScenario) ? config.initialScenario : config.scenarios[0].id;
  let selectedBotId = scenarios.get(scenarioId).botId;
  let view = 'bots';
  const tour = config.bots.flatMap(item => {
    const topics = config.scenarios.filter(s => s.botId === item.id);
    if (!topics.length) return [];
    return [
      {view: 'bots', botId: item.id},
      ...topics.flatMap(s => [
        {view: 'topics', botId: item.id, topicId: s.id},
        {view: 'chat', botId: item.id, topicId: s.id},
      ]),
      {view: 'topics', botId: item.id},
    ];
  });
  let tourIndex = 0;
  let tourTime = 0;
  let showHint = false;
  let pointerKey = '';
  const tourStep = () => tour[tourIndex];
  const recordingEnds = new Map(config.scenarios.map(s => [s.id, Math.max(T.recordingMs, voiceLengthMs(s) + 650)]));
  const voiceAt = () => recordingEnds.get(scenarioId);
  // Pick distinct tenths once per page so repeated messages retain their metrics.
  const durations = Array.from({length: (T.responseMaxMs - T.responseMinMs) / 100 + 1},
    (_, index) => T.responseMinMs + index * 100);
  const drawDuration = () => durations.splice(Math.floor(Math.random() * durations.length), 1)[0];
  const responseDurations = new Map(config.scenarios.map(s => [s.id, {first: drawDuration(), revision: drawDuration()}]));
  const responseDuration = (id, version = 'first') => responseDurations.get(id)[version];
  const replyAfterMs = () => responseDuration(scenarioId) - T.answerWriteMs;
  const responseAt = () => voiceAt() + responseDuration(scenarioId);
  const endAt = () => responseAt() + T.resultRevealMs;
  let cursor = reducedMotion.matches ? endAt() : 0;
  let playing = false;
  let frameId = null;
  let lastFrame = null;
  let autoplayId = null;
  let inViewport = true;
  let autoResume = false;
  let lastRenderKey = '';
  let lastControlKey = '';
  let lastAnnouncement = '';
  let currentDownload = null;
  let documentRequest = 0;
  let voiceAudio = null;
  let voiceLoadTimer = null;
  let activeVoiceMessage = null;
  let voiceRequest = 0;
  const savedCursors = new Map();
  const scenario = () => scenarios.get(scenarioId);
  const bot = () => bots.get(selectedBotId);
  const elapsed = () => Math.min(responseDuration(scenarioId), Math.max(0, cursor - voiceAt()));
  function phase() {
    if (cursor < voiceAt()) return 'recording';
    if (elapsed() < T.transcriptAfterMs) return 'voice';
    if (elapsed() < replyAfterMs()) return 'thinking';
    if (cursor < responseAt()) return 'answer';
    if (cursor < endAt()) return 'answered';
    return 'result';
  }
  const busy = () => view === 'chat' && cursor >= voiceAt() && cursor < responseAt();
  const stage = () => cursor < voiceAt() + T.transcriptAfterMs ? 'prompt' : cursor < endAt() ? 'response' : 'result';
  const conversationStarts = new Map();
  const historyOffsets = {
    voice: 0,
    transcript: T.transcriptAfterMs,
    thinking: T.transcriptAfterMs,
  };
  function conversationTimestamp(id, offset) {
    if (!conversationStarts.has(id)) conversationStarts.set(id, Date.now());
    return conversationStarts.get(id) + offset;
  }
  const conversationTime = (id, offset) => deviceClock.format(new Date(conversationTimestamp(id, offset)));
  const fileOffset = id => responseDuration(id) + T.resultRevealMs;
  const historyTime = (id, kind) => conversationTime(id,
    kind === 'file' ? fileOffset(id) : kind === 'answer' ? responseDuration(id) : historyOffsets[kind]);
  const messageTime = kind => historyTime(scenarioId, kind);
  const latestTopicTime = id => conversationStarts.has(id) ? historyTime(id, 'file') : deviceClock.format(new Date());
  function announce(text) {
    if (text === lastAnnouncement) return;
    lastAnnouncement = text;
    $('demo-announcement').textContent = text;
  }
  function cancelAutoplay() {
    if (autoplayId !== null) { clearTimeout(autoplayId); autoplayId = null; }
  }
  function stopVoice() {
    voiceRequest++;
    clearTimeout(voiceLoadTimer);
    voiceLoadTimer = null;
    if (voiceAudio) {
      voiceAudio.pause();
      voiceAudio.remove();
      voiceAudio = null;
    }
    setVoiceState(activeVoiceMessage, 'idle');
    activeVoiceMessage = null;
  }
  function setVoiceState(message, state) {
    if (!message) return;
    const control = message.querySelector('.voice-play');
    const playing = state === 'playing';
    message.classList.toggle('is-speaking', playing);
    control.innerHTML = icon(playing ? 'pause' : 'play');
    control.setAttribute('aria-label', {idle: L.voiceLabel, loading: L.voiceLoading, playing: L.voiceStop}[state]);
    if (state === 'loading') control.setAttribute('aria-busy', 'true');
    else control.removeAttribute('aria-busy');
  }
  function pause(reason = 'manual') {
    if (reason !== 'complete') sound.stop('hero');
    const wasPlaying = playing;
    playing = false;
    lastFrame = null;
    if (frameId !== null) cancelAnimationFrame(frameId);
    frameId = null;
    if (reason !== 'environment') { cancelAutoplay(); autoResume = false; }
    else if (wasPlaying) autoResume = true;
    savedCursors.set(scenarioId, cursor);
    main.dataset.paused = 'true';
    showHint = reason === 'manual';
    positionDemoPointer();
    renderControls();
  }
  function takeOver() {
    tourIndex = null;
    pause('interaction');
    stopVoice();
  }
  function showTourStep(index, resumeChat = false) {
    sound.stop('hero');
    tourIndex = index;
    tourTime = 0;
    const step = tourStep();
    view = step.view;
    selectedBotId = step.botId;
    if (view === 'chat') {
      const saved = scenarioId === step.topicId ? cursor : savedCursors.get(step.topicId);
      scenarioId = step.topicId;
      cursor = resumeChat && saved < endAt() ? saved : 0;
    }
    lastRenderKey = '';
  }
  function playRecording() {
    if (view !== 'chat' || cursor >= voiceAt()) return;
    if (cursor <= voiceLeadMs) sound.cue('hero', 'record');
    sound.voice('hero', scenario(), (cursor - voiceLeadMs) / 1000);
  }
  function soundHeroStep(previous) {
    if (view !== 'chat') return;
    const cues = [
      [voiceAt(), 'send'],
      [voiceAt() + 230, 'status'],
      [voiceAt() + T.transcriptAfterMs, 'receive'],
      [voiceAt() + T.transcriptAfterMs + 280, 'status'],
      [responseAt(), 'receive'],
      [endAt(), 'file'],
    ];
    for (const [time, name] of cues) {
      if (previous < time && cursor >= time) sound.cue('hero', name);
    }
  }
  function tick(timestamp) {
    if (!playing) return;
    const delta = lastFrame === null ? 0 : Math.min(100, timestamp - lastFrame);
    lastFrame = timestamp;
    if (tourStep() && (view !== 'chat' || cursor >= endAt())) {
      tourTime += delta;
      const delay = view === 'chat' ? T.tourResultMs : T.tourNavigationMs;
      if (tourTime >= delay) {
        showTourStep((tourIndex + 1) % tour.length);
        playRecording();
      }
    } else {
      const previous = cursor;
      cursor = Math.min(endAt(), cursor + delta);
      soundHeroStep(previous);
    }
    render();
    if (!tourStep() && cursor >= endAt()) {
      pause('complete');
      savedCursors.set(scenarioId, endAt());
      announce(`${L.resultReady}. ${scenario().file}.`);
    } else frameId = requestAnimationFrame(tick);
  }
  function resumePlayback() {
    claimPlayback('hero');
    cancelAutoplay();
    autoResume = false;
    playing = true;
    showHint = false;
    lastFrame = null;
    render();
    playRecording();
    frameId = requestAnimationFrame(tick);
  }
  function startOrResumeTour() {
    if (!tourStep()) {
      const topicId = view === 'chat' || scenario().botId === selectedBotId
        ? scenarioId
        : config.scenarios.find(s => s.botId === selectedBotId)?.id;
      const index = view === 'bots' ? 0 : tour.findIndex(step => step.view === 'chat' && step.topicId === topicId);
      showTourStep(Math.max(0, index), true);
    }
    resumePlayback();
  }
  function play(restart = false) {
    takeOver();
    if (view !== 'chat' && scenario().botId !== selectedBotId) {
      const next=config.scenarios.find(item=>item.botId===selectedBotId);
      if(next){scenarioId=next.id;cursor=savedCursors.get(next.id)??0;}
    }
    if (restart || cursor >= endAt()) {
      cursor = 0;
    }
    view = 'chat';
    selectedBotId = scenario().botId;
    lastRenderKey = '';
    resumePlayback();
  }
  function seek(step) {
    takeOver();
    view = 'chat'; selectedBotId = scenario().botId;
    cursor = step === 'prompt' ? voiceAt() : step === 'response' ? responseAt() + T.resultRevealMs/2 : endAt();
    // The first tab shows the sent task, before the transcript or reply.
    if (step === 'prompt') cursor = voiceAt() + Math.min(100, T.transcriptAfterMs / 2);
    lastRenderKey = '';
    render();
    announce(step === 'prompt' ? L.stepPrompt : step === 'response' ? L.stepResponse : L.stepResult);
  }
  function setView(next) {
    takeOver();
    view = next;
    lastRenderKey = '';
    render();
  }
  function goBack() {
    setView(view === 'topics' ? 'bots' : 'topics');
  }
  function openBotTopics(id) {
    selectedBotId = id;
    setView('topics');
  }
  function revealPhone() {
    $('phone-content').focus({preventScroll:true});
    $('phone').scrollIntoView({block:'nearest'});
  }
  function placeDemoPointer(marker, target, device, container, restart) {
    marker.hidden = !target;
    if (!target) return;
    const targetBox = target.getBoundingClientRect();
    marker.style.top = `${targetBox.top + targetBox.height / 2 - container.getBoundingClientRect().top}px`;
    const clickX = targetBox.left + Math.min(28, targetBox.width / 2);
    marker.style.setProperty('--demo-click-x', `${clickX - device.getBoundingClientRect().left}px`);
    if (restart) {
      const cursor = marker.querySelector('.demo-cursor');
      cursor.replaceWith(cursor.cloneNode());
    }
  }
  function positionDemoPointer() {
    const marker = $('demo-pointer');
    const device = $('phone');
    const step = tourStep();
    const guiding = Boolean(step && playing && (view !== 'chat' || cursor >= endAt()));
    let target = null;
    if (guiding || showHint) {
      if (view === 'bots') {
        target = [...phoneContent.querySelectorAll('[data-bot]')].find(row => row.dataset.bot === selectedBotId);
      } else if (view === 'topics' && step?.topicId) {
        target = [...phoneContent.querySelectorAll('[data-scenario]')].find(row => row.dataset.scenario === step.topicId);
      } else {
        target = device.querySelector('.tg-back');
      }
    }
    const key = target ? [view, selectedBotId, step?.topicId, showHint].join(':') : '';
    placeDemoPointer(marker, target, device, $('hero-visual'), key !== pointerKey);
    pointerKey = key;
  }
  function selectScenario(id, {autoplay = true} = {}) {
    if (!scenarios.has(id)) return;
    takeOver();
    scenarioId = id;
    selectedBotId = scenario().botId;
    cursor = reducedMotion.matches ? endAt() : (savedCursors.get(id) ?? 0);
    view = 'chat';
    lastRenderKey = ''; lastControlKey = '';
    render();
    selectRevision(id);
    announce(`${scenario().topic}. ${L.demoNote}.`);
    if (autoplay && !savedCursors.has(id) && !reducedMotion.matches) play();
  }
  function phoneHeaderMarkup(currentView, activeBot, activeScenario, typing) {
    if (currentView === 'bots') {
      return `<span class="tg-header-icon" aria-hidden="true">${icon('more')}</span><div class="tg-title"><strong>${esc(L.chats)}</strong><span class="tg-subtitle">${esc(L.folder)}</span></div><span class="tg-header-icon" aria-hidden="true">${icon('pencil')}</span>`;
    }
    const title = currentView === 'topics' ? activeBot.name : currentView === 'all' ? L.allMessages : activeScenario.topic;
    const backLabel = currentView === 'topics' ? L.chats : activeBot.name;
    const backText = currentView === 'topics' ? `<span>${esc(backLabel)}</span>` : '';
    const description = currentView === 'topics' ? L.bot : typing ? L.typing : activeBot.name;
    const dots = typing ? '<span class="typing-dots" aria-hidden="true"><i></i><i></i><i></i></span>' : '';
    return `<button class="tg-back${backText ? '' : ' tg-back-icon-only'}" type="button" data-action="back" aria-label="${esc(L.back)}: ${esc(backLabel)}">${icon('back')}${backText}</button><button class="tg-title" type="button" data-action="topics" aria-label="${esc(L.openTopics)}"><strong>${esc(title)}</strong><span class="tg-subtitle ${typing ? 'is-typing' : ''}">${dots}${esc(description)}</span></button><img class="tg-avatar" src="${esc(activeBot.avatar)}" alt="${esc(activeBot.name)}">`;
  }
  function renderHeader() {
    $('telegram-header').innerHTML = phoneHeaderMarkup(view, bot(), scenario(), busy());
  }
  function meta(kind, outgoing = false) {
    return `<span class="message-meta"><time>${esc(messageTime(kind))}</time>${outgoing ? icon('checks') : ''}</span>`;
  }
  function wave() {
    return Array.from({length:39},(_,i) => {
      const height = 22 + Math.abs(Math.sin(i * 1.71) * Math.cos(i * .23)) * 74;
      return `<i style="--bar:${height.toFixed(1)}%;--delay:${(i % 7 * .07).toFixed(2)}s"></i>`;
    }).join('');
  }
  function voiceBubble(s, messageMeta) {
    return `<div class="message out voice-message" data-message="voice"><div class="voice-row"><button type="button" class="voice-play" data-action="voice-play" data-voice-topic="${esc(s.id)}" aria-label="${esc(L.voiceLabel)}">${icon('play')}</button><div class="voice-data"><div class="waveform" aria-hidden="true">${wave()}</div><div class="voice-duration">${esc(s.voiceDuration)} <span aria-hidden="true">●</span></div></div></div>${messageMeta}</div>`;
  }
  function thought(elapsedMs, durationMs) {
    const progress = elapsedMs / durationMs;
    return config.thoughts.findLast(item => progress >= item.afterFraction) || config.thoughts[0];
  }
  function thinkingBubble(time, elapsedMs, durationMs) {
    const item = thought(elapsedMs, durationMs);
    return `<div class="message in thought-message" data-message="thinking"><span class="thinking-text" data-label="${esc(item.text)}">${esc(item.text)} <span class="thought-emoji">${esc(item.emoji)}</span></span><span class="elapsed">${Math.floor(elapsedMs / 1000)}${esc(L.seconds)}</span><time>${esc(time)}</time></div>`;
  }
  function updateThinking(container, elapsedMs, durationMs) {
    const bubble = container.querySelector('.thought-message');
    if (!bubble) return;
    const item = thought(elapsedMs, durationMs);
    const label = bubble.querySelector('.thinking-text');
    if (label.dataset.label !== item.text) {
      label.innerHTML = `${esc(item.text)} <span class="thought-emoji">${esc(item.emoji)}</span>`;
      label.dataset.label = item.text;
    }
    bubble.querySelector('.elapsed').textContent = `${Math.floor(elapsedMs / 1000)}${L.seconds}`;
  }
  const transcriptWave = () => `<div class="transcription-loader" aria-hidden="true">${icon('mic')}<span class="transcription-wave"></span></div>`;
  function transcriptBubble(s, meta, showWave) {
    return `<div class="message in transcript-message" data-message="transcript" aria-label="${esc(L.transcript)}"><blockquote class="transcript-quote"><p>${esc(s.voice)}</p></blockquote>${showWave ? transcriptWave() : ''}${meta}</div>`;
  }
  function metrics(contextPercent, responseMs) {
    const seconds = (responseMs / 1000).toLocaleString(locale,{maximumFractionDigits:1});
    const percent = Math.min(100,Math.max(0,Number(contextPercent)));
    const circles = '●'.repeat(Math.ceil(percent / (100/3))) + '○'.repeat(3-Math.ceil(percent/(100/3)));
    return `<div class="agent-metrics" title="${esc(L.metricsHint)}" aria-label="${esc(L.responseTime)}: ${seconds} ${esc(L.seconds)}. ${esc(L.context)}: ${percent}%. ${esc(L.metricsHint)}"><span>⏱ ${seconds} ${esc(L.seconds)}</span><span aria-hidden="true">·</span><span class="context-circles" aria-hidden="true">${circles}</span><span>${percent}%</span></div>`;
  }
  function fileBubble(s = scenario()) {
    return `<button type="button" class="file-message" data-action="document" aria-label="${esc(L.showResult)}: ${esc(s.file)}"><span class="file-icon">${icon('file')}</span><span class="file-info"><strong>${esc(s.file)}</strong><small>${esc(L.fileSize)}</small></span><time>${esc(messageTime('file'))}</time></button>`;
  }
  function renderChat() {
    const p = phase();
    let html = `<div class="chat-log"><span class="chat-date">${esc(L.today)}</span>`;
    if (cursor >= voiceAt()) html += voiceBubble(scenario(), meta('voice', true));
    if (cursor >= voiceAt() + T.transcriptAfterMs) {
      html += transcriptBubble(scenario(), meta('transcript'), cursor < voiceAt() + replyAfterMs());
    }
    if (p === 'voice') html += `<div class="message in" data-message="transcribing"><div class="transcription-loader">${icon('mic')}<span class="transcription-wave" aria-label="${esc(L.transcript)}"></span></div></div>`;
    if (p === 'thinking') html += thinkingBubble(messageTime('thinking'), elapsed(), replyAfterMs());
    if (cursor >= responseAt() || p === 'answer') html += `<div class="message in answer-message" data-message="answer"><p id="answer-text" class="${p === 'answer' ? 'stream-caret' : ''}">${cursor >= responseAt() ? esc(scenario().response) : ''}</p>${cursor >= responseAt() ? metrics(scenario().contextPercent, responseDuration(scenarioId)) : ''}${meta('answer')}</div>`;
    if (cursor >= endAt()) html += fileBubble();
    html += '</div>';
    phoneContent.innerHTML = html;
    phoneContent.scrollTop = phoneContent.scrollHeight;
  }
  function phoneListMarkup(currentView, {botId, activeTopic, highlightedBot, timestamp, messages, botItems = config.bots, scenarioItems = config.scenarios}) {
    let html = '';
    if (currentView === 'bots') {
      html = `<div class="list-search">${icon('search')}<span>${esc(L.search)}</span></div><div class="folder-tabs"><span>${esc(L.all)}</span><span>${esc(L.personal)}</span><span class="active">${esc(L.folder)}</span></div>`;
      botItems.forEach(item => {
        const first = scenarioItems.find(s => s.botId === item.id);
        const active = highlightedBot === item.id;
        html += `<button type="button" class="list-row ${active ? 'is-selected' : ''}" data-bot="${esc(item.id)}"><img class="list-avatar" src="${esc(item.avatar)}" alt=""><span class="row-body"><strong>${esc(item.name)}</strong><small>${esc(first.topic)} · ${esc(first.preview)}</small></span><span class="row-meta"><time>${esc(timestamp(first.id))}</time>${icon('pin')}</span></button>`;
      });
      html += `<p class="list-footnote">${esc(L.botListHint)}</p>`;
    } else if (currentView === 'topics') {
      html = `<button type="button" class="list-row" data-action="all"><span class="topic-icon outline">${icon('message')}</span><span class="row-body"><strong>${esc(L.allMessages)}</strong><small>${esc(L.allMessagesHint)}</small></span></button>`;
      scenarioItems.filter(s => s.botId === botId).forEach(s => {
        const active = activeTopic === s.id;
        html += `<button type="button" class="list-row ${active ? 'is-selected' : ''}" data-scenario="${esc(s.id)}"><span class="topic-icon ${esc(s.color)}">${icon(s.icon)}</span><span class="row-body"><strong>${esc(s.topic)}</strong><small>${esc(s.preview)}</small></span><span class="row-meta"><time>${esc(timestamp(s.id))}</time></span></button>`;
      });
      html += `<p class="list-footnote">${esc(L.topicHint)}</p>`;
    } else {
      html = '<div class="chat-log">';
      scenarioItems.filter(s => s.botId === botId).forEach(s => {
        html += `<button type="button" class="list-row" data-scenario="${esc(s.id)}"><span class="topic-icon ${esc(s.color)}">${icon(s.icon)}</span><span class="row-body"><strong>${esc(s.topic)}</strong><small>${esc(s.file)}</small></span></button>`;
        html += messages ? messages(s) : `<div class="message in"><p>${esc(s.response)}</p><span class="message-meta"><time>${esc(timestamp(s.id))}</time></span></div>`;
      });
      html += '</div>';
    }
    return html;
  }
  function renderList() {
    phoneContent.innerHTML = phoneListMarkup(view, {
      botId: selectedBotId, activeTopic: tourStep()?.topicId ?? scenarioId,
      highlightedBot: tourStep()?.botId, timestamp: latestTopicTime,
    });
    phoneContent.scrollTop = 0;
  }
  function updateLiveText() {
    const p = phase();
    const field = composer.querySelector('.composer-field');
    const text = $('composer-text');
    const action = $('composer-action');
    if (p === 'recording') {
      text.textContent = L.recording;
      field.classList.add('is-writing');
      action.className = 'composer-action is-recording';
      action.innerHTML = icon('mic');
      action.setAttribute('aria-label',L.recordingHint);
    } else {
      text.textContent = L.message;
      field.classList.remove('is-writing');
      action.className = 'composer-action';
      action.innerHTML = icon('mic');
      action.setAttribute('aria-label',L.voice);
    }
    if (p === 'thinking') updateThinking(phoneContent, elapsed(), replyAfterMs());
    if (p === 'answer') {
      const part = (elapsed()-replyAfterMs())/T.answerWriteMs;
      const text = $('answer-text');
      if (text) text.textContent = reducedMotion.matches ? scenario().response : scenario().response.slice(0,Math.ceil(part*scenario().response.length));
      phoneContent.scrollTop = phoneContent.scrollHeight;
    }
  }
  function renderControls() {
    const key = [playing,stage(),cursor>=endAt(),view,selectedBotId,scenarioId,tourIndex].join(':');
    if (key === lastControlKey) return;
    lastControlKey = key;
    const control = $('play-pause');
    const completed = !tourStep() && cursor>=endAt() && view==='chat';
    control.innerHTML = icon(playing ? 'pause' : completed ? 'replay' : 'play');
    control.classList.toggle('is-replay',completed && !playing);
    const nextScenario = view !== 'chat' && scenario().botId !== selectedBotId ? config.scenarios.find(s=>s.botId===selectedBotId) : scenario();
    const label = playing ? L.pause : tourStep() ? content.hero.cta_demo : view !== 'chat' ? `${L.play}: ${nextScenario.topic}` : completed ? L.replay : cursor>0 ? L.resume : L.play;
    control.setAttribute('aria-label',label); control.title = label;
    const cta = playing ? L.pause : content.hero.cta_demo;
    $('yaml-demo-cta').textContent = cta;
    $('start-demo-icon').innerHTML = icon(playing ? 'pause' : 'play');
    $('start-demo').setAttribute('aria-label', cta);
    for (const button of $('demo-bots').querySelectorAll('[data-bot]')) {
      const ownsScenario = view !== 'bots' && button.dataset.bot === selectedBotId;
      button.classList.toggle('is-current', ownsScenario);
      if (ownsScenario) button.setAttribute('aria-current', 'true');
      else button.removeAttribute('aria-current');
    }
    $('open-chats').setAttribute('aria-pressed', String(view === 'bots'));
    for (const button of $('demo-topics').querySelectorAll('[data-dialog]')) {
      const activeTopic = view === 'chat' ? scenarioId : tourStep()?.topicId;
      button.setAttribute('aria-pressed', String(button.dataset.dialog === activeTopic));
    }
    $('step-switcher').setAttribute('aria-label',L.stages);
    document.querySelectorAll('[data-step]').forEach(button => {
      const active = button.dataset.step === (view==='chat' ? stage() : '');
      button.setAttribute('aria-selected',String(active));
      button.tabIndex = active ? 0 : -1;
    });
    phoneContent.setAttribute('role',view==='chat'?'tabpanel':'region');
    if(view==='chat'){
      phoneContent.setAttribute('aria-labelledby',`step-${stage()}`);
      phoneContent.removeAttribute('aria-label');
    }else{
      phoneContent.removeAttribute('aria-labelledby');
      phoneContent.setAttribute('aria-label',view==='bots'?L.chats:view==='all'?L.allMessages:L.openTopics);
    }
    if (view !== 'chat') document.querySelector('[data-step="result"]').tabIndex=0;
    positionDemoPointer();
  }
  function publishDelivery(section, key, phone, result, kind) {
    section.dispatchEvent(new CustomEvent('aide:delivery', {
      bubbles: true,
      detail: key ? {key, phone, result, kind} : null,
    }));
  }

  function render() {
    const p = phase();
    main.dataset.phase = p; main.dataset.view = view; main.dataset.scenario = scenarioId;
    main.dataset.paused = String(!playing);
    const key = [view,scenarioId,selectedBotId,p,tourIndex].join(':');
    const changed = key !== lastRenderKey;
    if (changed) {
      lastRenderKey = key;
      $('result-cover').setAttribute('aria-hidden', String(view !== 'chat' || cursor < endAt()));
      renderHeader();
      phoneContent.classList.toggle('is-list',view==='bots'||view==='topics');
      composer.hidden = view !== 'chat';
      if (view==='chat') renderChat(); else renderList();
      positionDemoPointer();
      if (view==='chat') announce(`${scenario().topic}. ${cursor >= endAt() ? L.resultReady : p==='thinking' ? L.typing : p==='voice' ? L.voicePreview : (p==='answer'||p==='answered') ? L.stepResponse : L.stepPrompt}.`);
    }
    if (view === 'chat') updateLiveText();
    const preview = resultScenario();
    renderResult(preview);
    if (changed) {
      publishDelivery(main, view === 'chat' && p === 'result' ? scenarioId : null,
        $('phone'), $('result-window'), 'courier');
    }
    const ready = preview.id === scenarioId && cursor >= endAt();
    $('result-window').classList.toggle('is-ready', ready);
    $('result-state').textContent = ready ? L.resultReady : L.resultPreview;
    renderAgentMood(p, ready);
    renderControls();
  }
  function resultItems(s = scenario()) {
    return s.result.items.map(item => `<div class="result-item"><span>${icon(item.icon)}</span><div><h3>${esc(item.title)}</h3><p>${esc(item.text)}</p></div></div>`).join('');
  }
  function resultScenario() {
    if (view === 'bots' && tourStep()) {
      return config.scenarios.find(s => s.botId === tourStep().botId) ?? scenario();
    }
    if (view !== 'topics' && view !== 'all') return scenario();
    return scenarios.get(tourStep()?.topicId)
      ?? (scenario().botId === selectedBotId ? scenario() : config.scenarios.find(s => s.botId === selectedBotId))
      ?? scenario();
  }
  function renderAgentMood(phase, ready) {
    const agent = $('result-agent');
    const mood = view !== 'chat' ? 'waiting'
      : phase === 'thinking' ? 'thinking'
      : phase === 'answer' ? 'writing'
      : ready ? 'ready' : 'waiting';
    const emoji = {waiting: '💭', thinking: mood === 'thinking' ? thought(elapsed(), replyAfterMs()).emoji : '', writing: '✍️', ready: '✨'}[mood];
    if (agent.dataset.mood !== mood) agent.dataset.mood = mood;
    const label = $('result-agent-emoji');
    if (label.textContent !== emoji) label.textContent = emoji;
  }
  let displayedResultId;
  function renderResult(s) {
    if (displayedResultId === s.id) return;
    displayedResultId = s.id;
    $('result-window').dataset.scenario = s.id;
    $('browser-file').textContent=s.file;
    const draft = $('result-cover-draft');
    draft.hidden = !s.draftCover;
    if (s.draftCover) setImage(draft, s.draftCover);
    const sketch = $('result-cover-sketch');
    sketch.hidden = !s.sketchCover;
    if (s.sketchCover) setImage(sketch, s.sketchCover);
    const cover = $('result-cover');
    const fallback = coverFallback(s);
    cover.dataset.fallbackSrc = fallback.src;
    cover.dataset.fallbackAlt = fallback.alt;
    cover.alt = coverAlt(s);
    setImage(cover, coverFor(s));
    const avatar = $('result-cover-avatar');
    const avatarSrc = coverAvatarFor(s);
    $('result-agent').hidden = !avatarSrc;
    avatar.alt = bots.get(s.botId)?.name ?? '';
    if (avatarSrc) setImage(avatar, avatarSrc);
    $('result-title').textContent=s.result.title;
    $('result-subtitle').textContent=s.result.subtitle;
    $('result-items').innerHTML=resultItems(s);
    const illustration = $('result-sketch');
    illustration.hidden = !s.result.sketch;
    if (s.result.sketch) setImage(illustration, s.result.sketch);
    $('source-heading').textContent=L.sources;
    $('source-note').textContent=L.sourceNote;
    $('open-document-label').textContent=L.showResult;
    $('open-document').setAttribute('aria-label',`${L.showResult}: ${s.file}`);
    $('result-window').setAttribute('aria-label',`${L.documentLabel}: ${s.file}`);
  }
  const coverFor = s => s.result.cover || config.assets.cover;
  const coverAlt = s => s.result.coverAlt || ui.cover;
  const coverAvatarFor = s => s.avatar ?? bots.get(s.botId)?.avatar;
  function setImage(image, src) {
    image.classList.remove('image-unavailable');
    image.src = src;
  }
  function coverFallback(s) {
    const original = scenarios.get(s.id);
    if (original && coverFor(original) !== coverFor(s)) {
      return {src: coverFor(original), alt: coverAlt(original)};
    }
    return {src: config.assets.cover, alt: ui.cover};
  }
  function coverMarkup(s, className = '') {
    const fallback = coverFallback(s);
    return `<img class="${className}" src="${esc(coverFor(s))}" alt="${esc(coverAlt(s))}" data-fallback-src="${esc(fallback.src)}" data-fallback-alt="${esc(fallback.alt)}">`;
  }
  function resultDetails(result) {
    const details = result.details;
    return details ? `<details class="revision-details"><summary>${esc(details.label)}</summary><p>${esc(details.text)}</p></details>` : '';
  }
  function documentBody(cover, s, avatar) {
    return `<div class="document-art">${cover}${avatar ? `<img class="cover-avatar" src="${esc(avatar)}" alt="${esc(s.botName ?? bots.get(s.botId)?.name ?? '')}">` : ''}</div><h2 id="dialog-title">${esc(s.result.title)}</h2><p>${esc(s.result.subtitle)}</p><div class="result-items">${resultItems(s)}</div>${resultDetails(s.result)}<div class="result-sources"><h3>${esc(L.sources)}</h3><p>${esc(s.sourceNote ?? L.sourceNote)}. ${esc(L.sourceCount)}.</p></div>`;
  }
  async function portableCover(cover) {
    if (cover.startsWith('data:')) return cover;
    const response = await fetch(cover);
    if (!response.ok) throw new Error('Image unavailable');
    const blob = await response.blob();
    if (!blob.type.startsWith('image/')) throw new Error('Invalid image type');
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  }
  async function portableDocumentCover(s) {
    try {
      return `<img src="${esc(await portableCover(coverFor(s)))}" alt="${esc(coverAlt(s))}">`;
    } catch {
      const fallback = coverFallback(s);
      if (fallback.src === coverFor(s)) return '';
      const src = await portableCover(fallback.src).catch(() => '');
      return src ? `<img src="${esc(src)}" alt="${esc(fallback.alt)}">` : '';
    }
  }
  function showDocument(file, body) {
    pause(); stopVoice();
    const request = ++documentRequest;
    $('dialog-file').textContent = file;
    $('dialog-content').innerHTML = body;
    $('document-note').textContent = L.documentNote;
    $('close-document').setAttribute('aria-label', L.close);
    const download = $('download-document');
    $('download-document-label').textContent = L.download;
    download.removeAttribute('href');
    download.setAttribute('aria-disabled', 'true');
    const dialog = $('document-dialog');
    if (!dialog.open) dialog.showModal();
    return request;
  }

  function documentIsOpen(request) {
    return request === documentRequest && $('document-dialog').open;
  }

  function setDocumentDownload(html, file) {
    if (currentDownload) URL.revokeObjectURL(currentDownload);
    currentDownload = URL.createObjectURL(new Blob([html], {type: 'text/html;charset=utf-8'}));
    const download = $('download-document');
    download.href = currentDownload;
    download.download = file;
    download.removeAttribute('aria-disabled');
  }

  async function openDocument(s = resultScenario()) {
    const request = showDocument(s.file, documentBody(coverMarkup(s), s, coverAvatarFor(s)));
    const avatarSrc = coverAvatarFor(s);
    const [cover, avatar] = await Promise.all([
      portableDocumentCover(s),
      avatarSrc ? portableCover(avatarSrc).catch(() => undefined) : undefined,
    ]);
    if (!documentIsOpen(request)) return;
    const inlineStyle='body{font-family:Arial,sans-serif;margin:0;background:#f4f7fc;color:#14233d}main{max-width:880px;margin:30px auto;background:#fff;border-radius:24px;overflow:hidden;padding:0 36px 30px}img{width:calc(100% + 72px);margin-left:-36px;max-height:340px;object-fit:cover}h2{font-size:38px;letter-spacing:-.04em;line-height:1.05}p{line-height:1.5;color:#5b6980}.result-items{display:grid;gap:22px;margin:25px 0}.result-item{display:flex;gap:18px}.result-item>span{color:#0869ff}.result-item svg{width:30px;height:30px;fill:none;stroke:currentColor;stroke-width:1.8}h3{margin:0 0 6px}.result-item p{margin:0}.note{border-top:1px solid #e3eaf7;padding-top:18px;font-size:12px}@media(max-width:600px){main{margin:0;border-radius:0;padding:0 22px 22px}img{width:calc(100% + 44px);margin-left:-22px}h2{font-size:30px}}';
    const html=`<!doctype html><html lang="${locale}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(s.result.title)}</title><style>${inlineStyle}</style><main>${documentBody(cover,s,avatar)}<p class="note">${esc(L.documentNote)}</p></main></html>`;
    setDocumentDownload(html, s.file);
  }

  async function openHtmlPage(page) {
    const title = `<h2 class="visually-hidden" id="dialog-title">${esc(page.title)}</h2>`;
    const request = showDocument(page.file, `${title}<p role="status">${esc(ui.opening)}</p>`);
    try {
      const assets = await Promise.all(Object.values(page.assets).map(async path => [path, await portableCover(path)]));
      if (!documentIsOpen(request)) return;
      const html = assets.reduce((source, [path, data]) => source.replaceAll(path, data), page.html);
      const frame = document.createElement('iframe');
      frame.className = 'document-page';
      frame.title = page.title;
      frame.setAttribute('sandbox', '');
      frame.srcdoc = html;
      $('dialog-content').innerHTML = title;
      $('dialog-content').append(frame);
      setDocumentDownload(html, page.file);
    } catch {
      if (documentIsOpen(request)) $('dialog-content').innerHTML = `${title}<p role="status">${esc(ui.failed)}</p>`;
    }
  }
  function voicePreview(s = scenario(), revisionVoice = null) {
    if (!sound.enabled) {
      $('sound-status').textContent = ui.hint;
      return;
    }
    claimPlayback('voice');
    if (activeVoiceMessage) {
      const toggled = activeVoiceMessage === (revisionVoice ?? phoneContent.querySelector('.voice-message'));
      stopVoice();
      if (toggled) return;
    }
    if(!revisionVoice && cursor<voiceAt()+T.transcriptAfterMs){cursor=voiceAt()+T.transcriptAfterMs+100;lastRenderKey='';render();}
    const message = revisionVoice ?? phoneContent.querySelector('.voice-message');
    message.querySelector('.voice-error')?.remove();
    const request = ++voiceRequest;
    const finish = () => { if (request === voiceRequest) stopVoice(); };
    const fail = () => {
      if (request !== voiceRequest) return;
      finish();
      const notice = document.createElement('p');
      notice.className = 'voice-error';
      notice.textContent = L.voiceUnavailable;
      message.append(notice);
      announce(L.voiceUnavailable);
    };
    const loading = () => {
      if (request !== voiceRequest) return;
      clearTimeout(voiceLoadTimer);
      setVoiceState(message, 'loading');
      voiceLoadTimer = setTimeout(fail, 8000);
    };
    const started = () => {
      if (request !== voiceRequest) return;
      clearTimeout(voiceLoadTimer);
      setVoiceState(message, 'playing');
    };
    activeVoiceMessage = message;
    loading();
    if (!s.voiceAudio) {
      fail();
      return;
    }
    voiceAudio = document.createElement('audio');
    voiceAudio.hidden = true;
    voiceAudio.src = s.voiceAudio;
    document.body.append(voiceAudio);
    voiceAudio.addEventListener('playing', started);
    voiceAudio.addEventListener('waiting', loading);
    voiceAudio.addEventListener('pause', finish, {once: true});
    voiceAudio.addEventListener('ended', finish, {once: true});
    voiceAudio.addEventListener('error', fail, {once: true});
    voiceAudio.play().catch(fail);
  }
  const soundToggles = [...document.querySelectorAll('[data-sound-toggle]')];
  function syncSoundControls() {
    for (const button of soundToggles) {
      button.setAttribute('aria-pressed', String(sound.enabled));
      button.title = sound.enabled ? ui.disable : ui.enable;
    }
  }
  async function toggleSound(event) {
    if (sound.enabled) {
      sound.mute();
      stopVoice();
    } else {
      const trigger = event.currentTarget;
      for (const button of soundToggles) button.disabled = true;
      const recordings = content.onboarding?.turns.flatMap(turn => turn.recording?.voiceAudio ?? []) ?? [];
      await sound.enable([...config.scenarios.map(s => s.voiceAudio), ...recordings].filter(Boolean));
      for (const button of soundToggles) button.disabled = false;
      trigger.focus({preventScroll: true});
      if (!sound.enabled) {
        $('sound-status').textContent = ui.unsupported;
        return;
      }
      if (playing && !document.hidden) playRecording();
    }
    syncSoundControls();
    $('sound-status').textContent = sound.enabled ? ui.on : ui.off;
  }
  soundToggles.forEach(button => button.addEventListener('click', toggleSound));
  $('start-demo').addEventListener('click', () => {
    if (playing) {
      pause();
      return;
    }
    startOrResumeTour();
    revealPhone();
  });
  $('play-pause').addEventListener('click', () => {
    if (playing) pause();
    else if (tourStep()) resumePlayback();
    else play(cursor >= endAt());
  });
  $('composer-action').addEventListener('click',()=>{
    pause();stopVoice();
    if (cursor < endAt()) cursor = 0;
    play();
  });
  document.querySelectorAll('[data-step]').forEach(button=>{
    button.textContent={prompt:L.stepPrompt,response:L.stepResponse,result:L.stepResult}[button.dataset.step];
    button.addEventListener('click',()=>seek(button.dataset.step));
    button.addEventListener('keydown',event=>{
      if(!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;
      event.preventDefault();
      const buttons=[...document.querySelectorAll('[data-step]')];
      const index=buttons.indexOf(button);
      const next=event.key==='Home'?0:event.key==='End'?2:(index+(event.key==='ArrowRight'?1:-1)+3)%3;
      buttons[next].focus();seek(buttons[next].dataset.step);
    });
  });
  $('phone').addEventListener('click',event=>{
    const target=event.target.closest('button');if(!target)return;
    if(target.dataset.bot){openBotTopics(target.dataset.bot);return;}
    if(target.dataset.scenario){selectScenario(target.dataset.scenario);return;}
    const action=target.dataset.action;
    if(action==='back'){goBack();}
    else if(action==='topics'){setView('topics');}
    else if(action==='all'){setView('all');}
    else if(action==='document'){openDocument();}
    else if(action==='voice-play'){voicePreview();}
  });
  $('open-document').addEventListener('click', () => openDocument());
  $('close-document').addEventListener('click',()=>$('document-dialog').close());
  $('document-dialog').addEventListener('click',event=>{if(event.target===$('document-dialog'))$('document-dialog').close();});
  $('document-dialog').addEventListener('close',()=>{documentRequest++;if(currentDownload){URL.revokeObjectURL(currentDownload);currentDownload=null;}});
  const demoBots = $('demo-bots');
  demoBots.setAttribute('aria-label', L.chooseBots);
  demoBots.innerHTML = `<button type="button" id="open-chats" aria-controls="phone-content" aria-pressed="false">${icon('message')}<span>${esc(L.chats)}</span></button>` + config.bots.map(item =>
    `<button type="button" data-bot="${esc(item.id)}" aria-controls="phone-content" aria-label="${esc(L.openBotTopics)}: ${esc(item.name)}"><img src="${esc(item.avatar)}" alt=""><span>${esc(item.name)}</span></button>`
  ).join('');
  demoBots.hidden = false;
  $('open-chats').addEventListener('click', () => {
    setView('bots');
    revealPhone();
  });
  demoBots.addEventListener('click', event => {
    const button = event.target.closest('[data-bot]');
    if (!button) return;
    openBotTopics(button.dataset.bot);
    revealPhone();
  });
  const demoTopics = $('demo-topics');
  demoTopics.setAttribute('aria-label', L.chooseScenario);
  demoTopics.innerHTML = config.scenarios.map(item =>
    `<button type="button" data-dialog="${esc(item.id)}" aria-controls="phone-content" aria-pressed="false">${esc(item.topic)}</button>`
  ).join('');
  demoTopics.hidden = false;
  demoTopics.addEventListener('click', event => {
    const button = event.target.closest('[data-dialog]');
    if (button) selectScenario(button.dataset.dialog, {autoplay: false});
  });

  const revision = $('revision');
  const revisionTopics = $('revision-topics');
  const revisionStages = $('revision-stages');
  const revisionBots = $('revision-bots');
  const revisionPlay = $('revision-play');
  const revisionChat = $('revision-chat');
  const revisionHeader = $('revision-header');
  const revisionPages = $('revision-pages');
  const revisionDevice = revision.querySelector('.revision-phone');
  const revisionPointer = $('revision-pointer');
  const revisionSteps = ['before', 'instruction', 'after'];
  const revisionComposer = $('revision-composer');
  const revisionText = $('revision-composer-text');
  const keystrokeMs = 75;
  const typingDuration = text => Math.max(1, text.length) * keystrokeMs;
  function typeRequest(field, request, elapsedMs, channel) {
    const count = Math.min(request.length, 1 + Math.floor(elapsedMs / keystrokeMs));
    if (count <= field.textContent.length) return;
    field.textContent = request.slice(0, count);
    field.scrollLeft = field.scrollWidth;
    if (/\S/.test(request[count - 1])) sound.cue(channel, 'key');
  }
  const sendMs = 230;
  const answerMs = 400;
  const revisionTour = tour.flatMap(item => item.view === 'chat'
    ? [
        {...item, stage: 'before', duration: config.revision.stepMs.before},
        {...item, stage: 'before', cue: 'compose', duration: typingDuration(scenarios.get(item.topicId).revision.request)},
        {...item, stage: 'instruction', cue: 'send', duration: sendMs},
        {...item, stage: 'instruction', cue: 'status', duration: responseDuration(item.topicId, 'revision') - sendMs},
        {...item, stage: 'after', cue: 'receive', duration: answerMs},
        {...item, stage: 'after', cue: 'file', duration: config.revision.stepMs.after - answerMs},
      ]
    : [{...item, duration: T.tourNavigationMs}]);
  let revisionId = config.revision.initialScenario;
  let revisionBotId = scenarios.get(revisionId).botId;
  let revisionStage = 'after';
  let revisionView = 'chat';
  let revisionTourIndex = null;
  let revisionTimer = null;
  let revisionAnimationTimer = null;
  let revisionDeadline = 0;
  let revisionRemaining = 0;
  let activeRevisionPage;
  let revisionHint = false;
  let revisionPointerKey = '';
  let revisionHeaderMarkup = '';
  const revisionCue = () => revisionTour[revisionTourIndex]?.cue;

  function revisionDocument(version, id = revisionId) {
    const source = scenarios.get(id);
    if (version === 'before') return source;
    return {
      ...source,
      file: source.file.replace(/\.html$/, '-v2.html'),
      result: {...source.result, ...source.revision.result},
    };
  }

  function revisionPage(source, version) {
    const data = revisionDocument(version, source.id);
    const edited = version === 'after';
    return `<div class="revision-page" data-revision-page="${esc(source.id)}-${version}" inert>
      <div class="revision-page-header">
        <strong>${esc(data.result.publication || data.topic)}</strong>
        <span class="revision-badge${edited ? ' is-updated' : ''}">${edited ? '✓ ' : ''}${esc(edited ? config.revision.updated : config.revision.before)}</span>
      </div>
      <h3>${esc(data.result.title)}</h3>
      ${coverMarkup(data, 'revision-art')}
      <div class="revision-sections">
        ${data.result.items.map(item => `<section class="revision-section"><h4>${esc(item.title)}</h4><p>${esc(item.text)}</p></section>`).join('')}
      </div>
      ${resultDetails(data.result)}
    </div>`;
  }

  function revisionPreview() {
    const target = revisionTour[revisionTourIndex];
    const current = scenarios.get(revisionId);
    if (revisionView === 'chat') return {id: revisionId, version: revisionStage === 'after' && revisionCue() !== 'receive' ? 'after' : 'before'};
    const owner = revisionView === 'bots' ? target?.botId : revisionBotId;
    const next = scenarios.get(target?.topicId) ?? (owner && current.botId !== owner
      ? config.scenarios.find(s => s.botId === owner) : current);
    return {id: next.id, version: next.id === revisionId && revisionStage === 'after' ? 'after' : 'before'};
  }

  function renderRevisionPage() {
    const {id, version} = revisionPreview();
    const page = revisionPages.querySelector(`[data-revision-page="${id}-${version}"]`);
    if (page === activeRevisionPage) return;
    if (activeRevisionPage) activeRevisionPage.inert = true;
    page.inert = false;
    activeRevisionPage = page;
    $('revision-filename').textContent = revisionDocument(version, id).file;
  }

  function revisionFile(s, version, time, entering) {
    const data = revisionDocument(version, s.id);
    return `<div class="message in revision-file-bubble${entering ? ' enter' : ''}">
      <button type="button" data-revision-file="${version}" data-document-topic="${esc(s.id)}">${icon('file')}
        <span><strong>${esc(data.file)}</strong><small>HTML</small></span>
      </button>
      <time class="message-meta">${esc(time)}</time>
    </div>`;
  }

  const revisionRequestOffset = id => fileOffset(id) + 60_000;
  const revisionResponseOffset = id => revisionRequestOffset(id) + responseDuration(id, 'revision');
  function revisionResponseTime(s) {
    return conversationTime(s.id, revisionResponseOffset(s.id));
  }

  function revisionMessages(s, step, animate = false, cue) {
    const initial = animate && step === 'before' && !cue ? ' enter' : '';
    let messages = voiceBubble(s, `<span class="message-meta"><time>${historyTime(s.id, 'voice')}</time>${icon('checks')}</span>`);
    messages += transcriptBubble(s, `<time class="message-meta">${historyTime(s.id, 'transcript')}</time>`, true);
    messages += `<div class="message in answer-message${initial}" data-message="answer"><p>${esc(s.response)}</p>${metrics(s.contextPercent, responseDuration(s.id))}<time class="message-meta">${historyTime(s.id, 'answer')}</time></div>`;
    messages += revisionFile(s, 'before', historyTime(s.id, 'file'), Boolean(initial));
    if (step !== 'before') {
      const enter = animate && step === 'instruction' ? ' enter' : '';
      messages += `<div class="message out${enter}"><p>${esc(s.revision.request)}</p><time class="message-meta">${conversationTime(s.id, revisionRequestOffset(s.id))}${icon('checks')}</time></div>`;
    }
    if (step === 'instruction' && cue !== 'send') {
      messages += thinkingBubble(conversationTime(s.id, revisionRequestOffset(s.id)), 0, responseDuration(s.id, 'revision'));
    }
    if (step === 'after') {
      messages += `<div class="message in answer-message${animate && cue === 'receive' ? ' enter' : ''}" data-message="revision-answer"><p>${esc(s.revision.response)}</p>${metrics(s.revision.contextPercent, responseDuration(s.id, 'revision'))}<time class="message-meta">${revisionResponseTime(s)}</time></div>`;
      if (cue !== 'receive') messages += revisionFile(s, 'after', revisionResponseTime(s), animate);
    }
    return messages;
  }

  function renderRevisionChat(s, animate) {
    const offset = {
      before: fileOffset(s.id),
      instruction: revisionRequestOffset(s.id),
      after: revisionResponseOffset(s.id),
    }[revisionStage];
    revisionClockFloor = conversationTimestamp(s.id, offset);
    revisionChat.innerHTML = `<div class="chat-log revision-chat-log">${revisionMessages(s, revisionStage, animate, revisionCue())}</div>`;
    revisionChat.scrollTop = revisionStage === 'before' && revisionCue() !== 'compose' ? 0 : revisionChat.scrollHeight;
  }

  function renderRevisionList(target) {
    revisionChat.innerHTML = phoneListMarkup(revisionView, {
      botId: revisionBotId,
      activeTopic: target?.topicId ?? revisionId,
      highlightedBot: target?.botId,
      timestamp: latestTopicTime,
      messages: s => revisionMessages(s, 'after'),
    });
    revisionClockFloor = revisionView === 'all'
      ? Math.max(0, ...config.scenarios.filter(s => s.botId === revisionBotId)
        .map(s => conversationTimestamp(s.id, revisionResponseOffset(s.id))))
      : 0;
    revisionChat.scrollTop = 0;
  }

  function updateRevisionControls() {
    const playing = revisionTimer !== null;
    const target = revisionTour[revisionTourIndex];
    const chat = revisionView === 'chat';
    const typing = chat && revisionCue() === 'status' && playing;
    revision.dataset.playing = String(playing);
    revisionPlay.innerHTML = `${icon(playing ? 'pause' : 'play')}<span>${esc(playing ? L.pause : config.revision.play)}</span>`;
    const header = phoneHeaderMarkup(revisionView, bots.get(revisionBotId), scenarios.get(revisionId), typing);
    if (header !== revisionHeaderMarkup) {
      revisionHeaderMarkup = header;
      revisionHeader.innerHTML = header;
    }
    for (const button of revisionBots.querySelectorAll('button')) {
      const pressed = button.dataset.revisionBot
        ? button.dataset.revisionBot === (revisionView === 'bots' ? target?.botId : revisionBotId)
        : revisionView === 'bots';
      button.setAttribute('aria-pressed', String(pressed));
    }
    for (const button of revisionTopics.querySelectorAll('[data-revision-topic]')) {
      const highlighted = chat ? revisionId : target?.topicId;
      button.setAttribute('aria-pressed', String(button.dataset.revisionTopic === highlighted));
    }
    for (const button of revisionStages.querySelectorAll('[data-revision-stage]')) {
      button.setAttribute('aria-pressed', String(chat && button.dataset.revisionStage === revisionStage));
    }
    positionRevisionPointer();
  }

  function positionRevisionPointer() {
    const step = revisionTour[revisionTourIndex];
    const guiding = revisionTimer !== null && (revisionView !== 'chat' || revisionCue() === 'file');
    let target = null;
    if (guiding || revisionHint) {
      if (revisionView === 'bots') target = revisionChat.querySelector('[data-bot].is-selected');
      else if (revisionView === 'topics' && step?.topicId) target = revisionChat.querySelector('[data-scenario].is-selected');
      else target = revisionHeader.querySelector('.tg-back');
    }
    const key = target ? [revisionTourIndex, revisionView, revisionHint].join(':') : '';
    placeDemoPointer(revisionPointer, target, revisionDevice, revisionDevice, key !== revisionPointerKey);
    revisionPointerKey = key;
  }

  function renderRevision(animate = false) {
    const hasPreviousPage = Boolean(activeRevisionPage);
    const s = scenarios.get(revisionId);
    const chat = revisionView === 'chat';
    revisionComposer.hidden = !chat;
    revisionComposer.classList.toggle('is-typing', chat && revisionCue() === 'compose');
    revisionText.textContent = revisionCue() === 'compose' ? '' : L.message;
    revisionComposer.querySelector('.composer-action').innerHTML = icon(revisionCue() === 'compose' ? 'send' : 'mic');
    revisionChat.classList.toggle('is-list', revisionView === 'bots' || revisionView === 'topics');
    revisionChat.setAttribute('aria-label', {bots: L.chats, topics: L.openTopics, all: L.allMessages, chat: s.topic}[revisionView]);
    revision.dataset.view = revisionView;
    revision.dataset.scenario = revisionId;
    revision.dataset.stage = revisionStage;
    if (chat) renderRevisionChat(s, animate);
    else renderRevisionList(revisionTour[revisionTourIndex]);
    updateDeviceClock();
    renderRevisionPage();
    if (hasPreviousPage) {
      publishDelivery(revision, chat && revisionStage === 'after' && revisionCue() !== 'receive' ? revisionId : null,
        revisionDevice, $('revision-result'), 'jump');
    }
    updateRevisionControls();
  }

  function pauseRevision(showHint = false) {
    sound.stop('revision');
    clearInterval(revisionAnimationTimer);
    revisionAnimationTimer = null;
    if (revisionTimer !== null) {
      clearTimeout(revisionTimer);
      revisionTimer = null;
      revisionRemaining = Math.max(0, revisionDeadline - performance.now());
    }
    revisionHint = showHint;
    updateRevisionControls();
  }

  function updateRevisionThinking() {
    const duration = responseDuration(revisionId, 'revision');
    updateThinking(revisionChat, Math.min(duration, Math.max(0, duration - (revisionDeadline - performance.now()))), duration);
  }

  function scheduleRevisionStep() {
    clearInterval(revisionAnimationTimer);
    revisionAnimationTimer = null;
    revisionDeadline = performance.now() + revisionRemaining;
    revisionTimer = setTimeout(() => playRevisionStep((revisionTourIndex + 1) % revisionTour.length), revisionRemaining);
    if (revisionCue() === 'compose') {
      revisionAnimationTimer = setInterval(updateRevisionTyping, 50);
    } else if (revisionCue() === 'status') {
      revisionAnimationTimer = setInterval(updateRevisionThinking, 100);
    }
  }

  function updateRevisionTyping() {
    const request = scenarios.get(revisionId).revision.request;
    const elapsed = typingDuration(request) - Math.max(0, revisionDeadline - performance.now());
    typeRequest(revisionText, request, elapsed, 'revision');
  }

  function playRevisionStep(index) {
    revisionHint = false;
    revisionTourIndex = index;
    const item = revisionTour[index];
    revisionView = item.view;
    revisionBotId = item.botId;
    if (item.view === 'chat') {
      revisionId = item.topicId;
      revisionStage = item.stage;
    }
    revisionRemaining = item.duration;
    scheduleRevisionStep();
    renderRevision(true);
    if (item.cue === 'compose') updateRevisionTyping();
    if (item.cue === 'status') updateRevisionThinking();
    if (item.cue && item.cue !== 'compose') sound.cue('revision', item.cue);
  }

  function navigateRevision(view, botId = revisionBotId, stage = revisionStage) {
    pauseRevision();
    stopVoice();
    revisionTourIndex = null;
    revisionView = view;
    revisionBotId = botId;
    revisionStage = stage;
    renderRevision();
  }

  function selectRevision(id) {
    revisionId = id;
    navigateRevision('chat', scenarios.get(id).botId, 'after');
    revisionChat.scrollTop = 0;
  }

  revisionPages.innerHTML = config.scenarios.map(s => revisionPage(s, 'before') + revisionPage(s, 'after')).join('');
  revisionTopics.setAttribute('aria-label', L.chooseScenario);
  revisionTopics.innerHTML = config.scenarios.map(s =>
    `<button type="button" data-revision-topic="${esc(s.id)}" aria-controls="revision-result revision-chat">${esc(s.topic)}</button>`
  ).join('');
  revisionStages.setAttribute('aria-label', config.revision.stages);
  revisionStages.innerHTML = revisionSteps.map(step =>
    `<button type="button" data-revision-stage="${step}" aria-controls="revision-result revision-chat">${esc(config.revision[step])}</button>`
  ).join('');
  revisionBots.setAttribute('aria-label', L.chooseBots);
  revisionBots.innerHTML = `<button type="button" data-revision-chats aria-controls="revision-chat">${icon('message')}<span>${esc(L.chats)}</span></button>`
    + config.bots.map(item => `<button type="button" data-revision-bot="${esc(item.id)}" aria-controls="revision-chat">
      <img src="${esc(item.avatar)}" alt=""><span>${esc(item.name)}</span>
    </button>`).join('');
  revision.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button) return;
    const {revisionTopic, revisionStage: step, revisionBot, revisionFile: file, action} = button.dataset;
    const topic = revisionTopic ?? button.dataset.scenario;
    const owner = revisionBot ?? button.dataset.bot;
    if (topic) {
      selectScenario(topic, {autoplay: false});
      if (!button.isConnected) revisionHeader.querySelector('.tg-back').focus();
    } else if (step) {
      navigateRevision('chat', scenarios.get(revisionId).botId, step);
    } else if (owner) {
      navigateRevision('topics', owner);
      if (!button.isConnected) revisionHeader.querySelector('.tg-back').focus();
    } else if (action === 'voice-play') {
      voicePreview(scenarios.get(button.dataset.voiceTopic), button.closest('.voice-message'));
    } else if (action === 'back') {
      navigateRevision(revisionView === 'topics' ? 'bots' : 'topics');
      (revisionHeader.querySelector('.tg-back') ?? revisionBots.querySelector('[data-revision-chats]')).focus();
    } else if (action === 'topics' || action === 'all') {
      navigateRevision(action);
      (action === 'all' ? revisionHeader.querySelector('.tg-back') : revisionHeader.querySelector('.tg-title')).focus();
    } else if (button.hasAttribute('data-revision-chats')) {
      navigateRevision('bots');
    } else if (file || button.id === 'revision-open') {
      pauseRevision();
      openDocument(revisionDocument(file ?? 'after', button.dataset.documentTopic ?? revisionPreview().id));
    }
  });
  revisionPlay.addEventListener('click', () => {
    if (revisionTimer !== null) pauseRevision(true);
    else {
      claimPlayback('revision');
      if (revisionTourIndex === null) playRevisionStep(0);
      else {
        revisionHint = false;
        scheduleRevisionStep();
        updateRevisionControls();
      }
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) pauseRevision();
  });
  window.addEventListener('pagehide', () => pauseRevision());
  if ('IntersectionObserver' in window) {
    const revisionVisibility = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting && revisionTimer !== null) pauseRevision();
    }, {threshold: .08});
    revisionVisibility.observe(revisionDevice);
  }
  const revisionLayoutObserver = new ResizeObserver(positionRevisionPointer);
  revisionLayoutObserver.observe(revisionDevice);
  renderRevision();

  const layoutObserver = new ResizeObserver(positionDemoPointer);
  layoutObserver.observe($('hero-visual'));
  layoutObserver.observe($('phone'));
  positionDemoPointer();

  document.addEventListener('visibilitychange',()=>{
    if(document.hidden){pause('environment');stopVoice();}
    else if(autoResume&&inViewport){resumePlayback();}
  });
  if('IntersectionObserver' in window){
    const observer=new IntersectionObserver(entries=>{
      inViewport=entries[0].isIntersecting;
      if(!inViewport)pause('environment');
      else if(autoResume&&!document.hidden)resumePlayback();
    },{threshold:.08});
    observer.observe($('hero-visual'));
  }
  reducedMotion.addEventListener('change',()=>{
    if(reducedMotion.matches){pause();stopVoice();cursor=endAt();lastRenderKey='';render();}
  });
  window.addEventListener('pagehide',()=>{pause();stopVoice();if(currentDownload)URL.revokeObjectURL(currentDownload);});
  // Read-only inspection surface for QA; interaction uses the same visible controls.
  Object.defineProperty(window,'AIDE_DEMO_STATE',{get:()=>Object.freeze({scenarioId,botId:selectedBotId,view,phase:phase(),cursorMs:Math.round(cursor),responseElapsedMs:Math.round(elapsed()),playing,reducedMotion:reducedMotion.matches,file:scenario().file,topic:scenario().topic})});
  // Shared presentation contract for team.js. Playback state remains private to
  // each scene; the team can reuse genuine history, clocks, files and Telegram
  // markup without cloning the first two controllers. See TEAM-HANDOFF.md.
  Object.defineProperty(window, 'AidePresentation', {value: Object.freeze({
    escape: esc,
    icon,
    phoneHeader: phoneHeaderMarkup,
    phoneList: phoneListMarkup,
    metrics,
    thinkingBubble,
    updateThinking,
    voiceBubble,
    transcriptBubble,
    transcriptWave,
    history: id => revisionMessages(scenarios.get(id), 'after'),
    historyEnd: id => conversationTimestamp(id, revisionResponseOffset(id)),
    document: (id, version = 'after') => revisionDocument(version, id),
    openDocument,
    openHtmlPage,
    playVoice: (id, element) => voicePreview(scenarios.get(id), element),
    stopVoice,
    claimPlayback: () => claimPlayback('team'),
    registerTeamPause: handler => { pauseTeam = handler; },
    onboardingPlayback: Object.freeze({
      claim: () => claimPlayback('onboarding'),
      registerPause: handler => { pauseOnboarding = handler; },
      cue: name => sound.cue('onboarding', name),
      voice: (recording, offset) => sound.voice('onboarding', recording, offset),
      previewVoice: (message, recording) => voicePreview(recording, message),
      stopSound: () => sound.stop('onboarding'),
      typeRequest: (field, text, elapsedMs) => typeRequest(field, text, elapsedMs, 'onboarding'),
    }),
    cue: name => sound.cue('team', name),
    stopSound: () => sound.stop('team'),
    placePointer: placeDemoPointer,
    publishDelivery,
    typingDuration,
    typeRequest: (field, text, elapsedMs) => typeRequest(field, text, elapsedMs, 'team'),
    duration: () => drawDuration(),
    formatTime: timestamp => deviceClock.format(new Date(timestamp)),
  })});
  const setupDialog = document.querySelector('#setup-dialog');
  if (setupDialog) {
    const setupSections = [...setupDialog.querySelectorAll('.setup-panel')];
    const showSetupStep = index => {
      setupSections.forEach((section, i) => { section.hidden = i !== index; });
      setupDialog.querySelectorAll('.setup-steps li').forEach((item, i) => {
        if (i === index) item.setAttribute('aria-current', 'step');
        else item.removeAttribute('aria-current');
      });
    };
    const openSetup = () => {
      if (setupDialog.open) return;
      showSetupStep(0);
      setupDialog.showModal();
    };
    for (const button of document.querySelectorAll('[data-setup-open]')) button.addEventListener('click', openSetup);
    for (const button of setupDialog.querySelectorAll('[data-setup-step]')) {
      button.addEventListener('click', () => showSetupStep(Number(button.dataset.setupStep)));
    }
    setupDialog.addEventListener('click', event => {
      if (event.target === setupDialog) setupDialog.close();
    });
    if (new URLSearchParams(location.search).get('setup') === '1') openSetup();
  }
  showTourStep(0);
  updateDeviceClock();
  window.setInterval(updateDeviceClock, 1000);
  render();
  if (config.autoplay && !reducedMotion.matches) {
    autoplayId = setTimeout(() => {
      autoplayId = null;
      if (inViewport && !document.hidden) resumePlayback();
      else autoResume = true;
    }, T.startDelayMs);
  }
})();
