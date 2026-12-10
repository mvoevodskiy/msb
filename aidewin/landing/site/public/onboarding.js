/* Scripted first conversation. No message input, network calls or credentials. */
(() => {
  'use strict';
  const config = window.AIDE_HERO?.onboarding;
  const P = window.AidePresentation;
  const $ = id => document.getElementById(`onboarding-${id}`);
  const section = document.getElementById('onboarding');
  if (!section || !config || !P) return;

  const audio = P.onboardingPlayback;
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  const phone = $('phone');
  const chat = $('chat');
  const log = $('log');
  const composer = $('composer');
  const input = $('input');
  const send = $('send');
  const pointer = $('pointer');
  const play = $('play');
  const replay = $('replay');
  const openSiteButton = $('open-site');
  const showDelivery = key => P.publishDelivery(section, key, phone, openSiteButton, 'onboarding');
  const subtitle = $('subtitle');
  const {labels: demoLabels, timing} = window.AIDE_HERO.demo;
  const placeholder = demoLabels.message;
  const writingMs = timing.answerWriteMs;
  const sendMs = 230;
  const recordingLead = .16;
  const {escape: esc, icon} = P;

  const durations = Array.from(
    {length: (config.responseMaxMs - config.responseMinMs) / 100 + 1},
    (_, index) => config.responseMinMs + index * 100,
  );
  const turns = config.turns.map(turn => {
    const [duration] = durations.splice(Math.floor(Math.random() * durations.length), 1);
    return {...turn, duration};
  });
  const recordings = new Map(turns.flatMap(({recording}) => recording ? [[recording.id, recording]] : []));
  const steps = [];
  let offset = 0;
  function addStep(kind, ms, turn, cue) {
    steps.push({kind, ms, turn, cue, at: offset});
    offset += ms;
  }
  addStep('greeting', 1700, null, 'receive');
  for (const turn of turns) {
    if (turn.recording) {
      addStep('record', turn.recording.durationMs + 250, turn, 'record');
      addStep('aim-voice', 1100, turn);
    } else {
      addStep('type', P.typingDuration(turn.request), turn);
      addStep('aim', 1050, turn);
    }
    addStep('sent', sendMs, turn, 'send');
    if (turn.kind === 'confirmation') {
      addStep('save-service', 1450, turn, 'status');
      addStep('connected', 1050, turn, 'receive');
    } else if (turn.recording) {
      addStep('transcribing', 1450, turn, 'status');
      addStep('transcript', 1400, turn, 'receive');
    }
    addStep('think', turn.duration - sendMs - writingMs, turn, 'status');
    addStep('write', writingMs, turn, 'receive');
    addStep('answer', 1950, turn);
    if (turn.offer) addStep('offer', 1300, turn);
    if (turn.result) addStep('result', 2400, turn, 'file');
    if (turn.site) addStep('site', 1750, turn, 'file');
  }
  const typingSteps = new Set(['type', 'aim']);
  let index = -1;
  let elapsed = 0;
  let playing = false;
  let complete = false;
  let frame = 0;
  let lastTick = 0;
  let startTime = Date.now();
  let messageTime = startTime;
  let incomingText;

  function updateClock() {
    $('time').textContent = P.formatTime(Math.max(Date.now(), messageTime));
  }

  function meta(time, outgoing = false) {
    return `<span class="message-meta"><time>${esc(P.formatTime(time))}</time>${outgoing ? icon('checks') : ''}</span>`;
  }

  function bubble(text, outgoing, time, {metrics = '', entering = false} = {}) {
    return `<div class="message ${outgoing ? 'out' : 'in'}${entering ? ' enter' : ''}"><p>${esc(text)}</p>${metrics}${meta(time, outgoing)}</div>`;
  }

  function outgoing(turn, time, entering = false) {
    if (turn.recording) return P.voiceBubble(turn.recording, meta(time, true));
    if (turn.kind === 'confirmation') {
      return `<div class="message out enter" data-message="demo-confirmation">
        <p><strong>${esc(config.integration.confirmationLabel)}</strong></p><p aria-hidden="true">${esc(turn.request)}</p>${meta(time, true)}
      </div>`;
    }
    return bubble(turn.request, true, time, {entering});
  }

  function integrationOffer(time) {
    const {heading, safety} = config.integration;
    return `<div class="message in onboarding-integration" data-message="integration">
      <p><strong>${esc(heading)}</strong></p>
      <p>${esc(safety)}</p>${meta(time)}
    </div>`;
  }

  function integrationStatus(kind, time) {
    const label = config.integration[kind === 'save-service' ? 'saving' : 'connected'];
    return `<div class="message in onboarding-integration-status" data-message="deepgram-${kind}"><p>${esc(label)}</p>${meta(time)}</div>`;
  }

  function transcript(recording, time) {
    return P.transcriptBubble(recording, meta(time), true);
  }

  function result(time, entering = false) {
    const {src, file, caption, alt} = config.result;
    return `<div class="message in onboarding-result${entering ? ' enter' : ''}" data-message="logo-result">
      <a href="${esc(src)}" download="${esc(file)}" aria-label="${esc(file)}"><img src="${esc(src)}" alt="${esc(alt)}" width="900" height="600"></a>
      <p>${esc(caption)}</p>${meta(time)}
    </div>`;
  }

  function siteAttachment(time, entering = false) {
    const {file, action, previewTitle, assets} = config.siteMockup;
    return `<div class="message in revision-file-bubble${entering ? ' enter' : ''}" data-message="onboarding-site">
      <button type="button" data-onboarding-site aria-label="${esc(action)}: ${esc(file)}">
        ${icon('file')}<span><strong>${esc(file)}</strong><small>HTML</small></span>
        <span class="onboarding-site-preview" aria-hidden="true">
          <span class="onboarding-site-preview-heading">
            <img src="${esc(assets.mark)}" alt="" width="256" height="256"><strong>${esc(previewTitle)}</strong>
          </span>
          <img class="onboarding-site-preview-cover" src="${esc(assets.cover)}" alt="" width="1920" height="640">
        </span>
      </button>${meta(time)}
    </div>`;
  }

  function append(markup) {
    log.insertAdjacentHTML('beforeend', markup);
  }

  function summaryMessage(turn, time, entering) {
    const {heading, status, columns, rows, quoteLabel, quote, photoAlt, emblemAlt, action} = config.summary;
    const {mark, cover} = config.siteMockup.assets;
    const tableRows = rows.map(([step, outcome]) =>
      `<tr><th scope="row">${esc(step)}</th><td>${esc(outcome)}</td></tr>`
    ).join('');
    return `<article class="message in onboarding-summary${entering ? ' enter' : ''}" data-message="onboarding-summary">
      <header class="onboarding-summary-heading">
        <h3>${esc(heading)}</h3><span>${esc(status)}</span>
      </header>
      <img class="onboarding-summary-cover" src="${esc(cover)}" alt="${esc(photoAlt)}" width="1920" height="640">
      <table class="onboarding-summary-table">
        <thead><tr><th scope="col">${esc(columns[0])}</th><th scope="col">${esc(columns[1])}</th></tr></thead>
        <tbody>${tableRows}</tbody>
      </table>
      <blockquote class="onboarding-summary-quote"><strong>${esc(quoteLabel)}</strong><p>${esc(quote)}</p></blockquote>
      <div class="onboarding-summary-result">
        <img src="${esc(mark)}" alt="${esc(emblemAlt)}" width="256" height="256">
        <button type="button" data-onboarding-site>${icon('expand')}${esc(action)}</button>
      </div>
      <div class="onboarding-summary-meta">${P.metrics(turn.context, turn.duration)}${meta(time)}</div>
    </article>`;
  }

  function reply(turn, time, entering = false) {
    if (turn.summary) return summaryMessage(turn, time, entering);
    return bubble(turn.response, false, time, {metrics: P.metrics(turn.context, turn.duration)});
  }

  function showGreeting(entering = false) {
    incomingText = undefined;
    log.innerHTML = `<p class="chat-date">${esc(config.labels.connected)}</p>${bubble(config.greeting, false, startTime, {entering})}`;
  }

  function showTranscript(visibleTurns) {
    messageTime = startTime;
    showGreeting();
    for (const step of steps) {
      const {turn, kind} = step;
      if (!turn) continue;
      if (!visibleTurns.includes(turn)) break;
      messageTime = startTime + step.at;
      switch (kind) {
        case 'sent':
          if (turn.kind !== 'confirmation') append(outgoing(turn, messageTime));
          break;
        case 'connected': append(integrationStatus(kind, messageTime)); break;
        case 'transcript': append(transcript(turn.recording, messageTime)); break;
        case 'answer': append(reply(turn, messageTime)); break;
        case 'offer': append(integrationOffer(messageTime)); break;
        case 'result': append(result(messageTime)); break;
        case 'site': append(siteAttachment(messageTime)); break;
      }
    }
    chat.scrollTop = chat.scrollHeight;
    updateClock();
  }

  function updateControls() {
    const kind = steps[index]?.kind;
    const readyToSend = playing && (kind === 'aim' || kind === 'aim-voice');
    const recording = kind === 'record' || kind === 'aim-voice';
    const typing = typingSteps.has(kind);
    const agentTyping = playing && (kind === 'think' || kind === 'write');
    const label = playing ? 'pause' : complete ? 'replay' : index >= 0 ? 'resume' : 'play';
    section.dataset.playing = String(playing);
    openSiteButton.hidden = !log.querySelector('[data-onboarding-site]');
    section.dataset.phase = complete ? 'complete' : kind || 'preview';
    for (const span of play.querySelectorAll('[data-label]')) {
      span.setAttribute('aria-hidden', String(span.dataset.label !== label));
    }
    $('play-icon').innerHTML = icon(({play: 'play', pause: 'pause', resume: 'play', replay: 'replay'})[label]);
    if (!typing) input.textContent = recording ? config.integration.record : placeholder;
    composer.classList.toggle('is-typing', typing);
    $('mic').classList.toggle('is-recording', playing && kind === 'record');
    $('mic').hidden = readyToSend;
    send.hidden = !readyToSend;
    subtitle.classList.toggle('is-typing', agentTyping);
    subtitle.innerHTML = agentTyping
      ? `<span class="typing-dots" aria-hidden="true"><i></i><i></i><i></i></span>${esc(demoLabels.typing)}`
      : esc(config.labels.waiting);
    P.placePointer(pointer, readyToSend ? send : null, phone, phone, readyToSend && pointer.hidden);
  }

  function pause() {
    showDelivery(null);
    audio.stopSound();
    if (!playing) return;
    playing = false;
    cancelAnimationFrame(frame);
    updateControls();
  }

  function finish() {
    if (reduced.matches) showTranscript(turns);
    complete = true;
    pause();
    updateControls();
    $('announcement').textContent = config.labels.complete;
  }

  function advance() {
    index += 1;
    elapsed = 0;
    const step = steps[index];
    if (!step) return finish();

    messageTime = startTime + step.at;
    const time = P.formatTime(messageTime);
    switch (step.kind) {
      case 'greeting':
        showGreeting(true);
        break;
      case 'type':
        input.textContent = '';
        break;
      case 'record':
        audio.voice(step.turn.recording.voiceAudio, -recordingLead);
        break;
      case 'sent':
        append(outgoing(step.turn, messageTime, true));
        break;
      case 'offer':
        append(integrationOffer(messageTime));
        break;
      case 'save-service':
        log.querySelector('[data-message="demo-confirmation"]')?.remove();
        append(integrationStatus(step.kind, messageTime));
        break;
      case 'connected':
        log.lastElementChild.outerHTML = integrationStatus(step.kind, messageTime);
        break;
      case 'transcribing':
        append(`<div class="message in transcript-message" data-message="transcribing"><p>${esc(config.integration.transcribing)}</p>${P.transcriptWave()}${meta(messageTime)}</div>`);
        break;
      case 'transcript':
        log.lastElementChild.outerHTML = transcript(step.turn.recording, messageTime);
        break;
      case 'result':
        append(result(messageTime, true));
        break;
      case 'site':
        append(siteAttachment(messageTime, true));
        break;
      case 'think':
        append(P.thinkingBubble(time, 0, step.ms));
        break;
      case 'write':
        log.querySelector('.thought-message').outerHTML = '<div class="message in enter answer-message"><p class="stream-caret"></p></div>';
        incomingText = log.lastElementChild.firstElementChild;
        break;
      case 'answer':
        incomingText.parentElement.outerHTML = reply(step.turn, messageTime, true);
        incomingText = undefined;
        break;
    }
    chat.scrollTop = chat.scrollHeight;
    updateControls();
    if (step.cue) audio.cue(step.cue);
    if (step.kind === 'site') showDelivery(config.siteMockup.file);
    updateClock();
  }

  function tick(now) {
    if (!playing) return;
    const step = steps[index];
    elapsed = Math.min(step.ms, elapsed + now - lastTick);
    lastTick = now;
    if (step.kind === 'type') audio.typeRequest(input, step.turn.request, elapsed);
    if (step.kind === 'think') P.updateThinking(log, elapsed, step.ms);
    if (step.kind === 'write') {
      const length = Math.ceil(step.turn.response.length * elapsed / step.ms);
      incomingText.textContent = step.turn.response.slice(0, length);
      chat.scrollTop = chat.scrollHeight;
    }
    if (elapsed >= step.ms) advance();
    if (playing) frame = requestAnimationFrame(tick);
  }

  function start(restart = false) {
    if (restart) {
      pause();
      index = -1;
    }
    audio.claim();
    $('announcement').textContent = '';
    if (window.matchMedia('(max-width: 700px)').matches) {
      phone.closest('.onboarding-device').scrollIntoView({
        block: 'nearest', behavior: reduced.matches ? 'auto' : 'smooth',
      });
    }
    if (reduced.matches) return finish();
    if (complete) index = -1;
    complete = false;
    playing = true;
    lastTick = performance.now();
    if (index < 0) {
      startTime = Date.now();
      messageTime = startTime;
      advance();
    } else {
      updateControls();
      const step = steps[index];
      if (step?.kind === 'record') audio.voice(step.turn.recording.voiceAudio, elapsed / 1000 - recordingLead);
    }
    frame = requestAnimationFrame(tick);
  }

  audio.registerPause(pause);
  play.addEventListener('click', () => {
    if (playing) pause();
    else start();
  });
  replay.setAttribute('aria-label', config.labels.replay);
  replay.addEventListener('click', () => start(true));
  send.setAttribute('aria-label', config.labels.send);
  function selectStep(...kinds) {
    if (!playing || !kinds.includes(steps[index]?.kind)) return;
    advance();
    lastTick = performance.now();
    chat.focus({preventScroll: true});
  }
  send.addEventListener('click', () => selectStep('aim', 'aim-voice'));
  function openSite() {
    pause();
    P.openHtmlPage(config.siteMockup);
  }
  openSiteButton.addEventListener('click', openSite);
  log.addEventListener('click', event => {
    if (event.target.closest('[data-onboarding-site]')) return openSite();
    const voiceButton = event.target.closest('.voice-play');
    const recording = recordings.get(voiceButton?.dataset.voiceTopic);
    if (recording) audio.previewVoice(voiceButton.closest('.voice-message'), recording);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) pause();
  });
  window.addEventListener('pagehide', pause);
  reduced.addEventListener('change', () => {
    if (reduced.matches && playing) finish();
  });
  if ('IntersectionObserver' in window) {
    let wasVisible = false;
    new IntersectionObserver(([entry]) => {
      if (wasVisible && !entry.isIntersecting) pause();
      wasVisible = entry.isIntersecting;
    }, {threshold: 0}).observe(phone);
  }
  window.addEventListener('load', () => {
    if (location.hash === '#onboarding') section.scrollIntoView();
  }, {once: true});

  showTranscript(turns.slice(0, 2));
  updateControls();
  play.hidden = false;
  replay.hidden = false;
  window.setInterval(updateClock, 1000);
})();
