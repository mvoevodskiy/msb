/** Third scene: roles and one explicitly saved working preference.
 * Copy lives in content/team.yaml; layout in pages/team.html and team.css.
 * AidePresentation supplies the existing Telegram UI, histories and documents.
 * This is a local scripted example, not a connection to the agents' backend.
 */
(() => {
  'use strict';
  const section = document.getElementById('team');
  const config = window.AIDE_HERO?.team;
  const P = window.AidePresentation;
  if (!section || !config?.roles?.length || !P) return;

  const $ = id => document.getElementById(id);
  const {escape: esc, icon} = P;
  const L = config.labels;
  const T = config.timing;
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const sourceEnds = config.roles.filter(role => role.sourceScenario).map(role => P.historyEnd(role.sourceScenario));
  const startTime = Math.max(...sourceEnds, Date.now() - 60_000) + 60_000;
  const {answerWriteMs: writingMs, tourNavigationMs} = window.AIDE_HERO.demo.timing;
  const roles = config.roles.map((role, index) => {
    const duration = P.duration();
    const requestAt = startTime + index * 60_000;
    return {...role, botId: role.id, preview: role.request, duration, requestAt, answerAt: requestAt + duration};
  });
  const roleMap = new Map(roles.map(role => [role.id, role]));
  const memoryOwner = roles[0].id;
  const chat = $('team-chat');
  const header = $('team-header');
  const playButton = $('team-play');
  const playLabels = playButton.querySelectorAll('[data-play-label]');
  const playIcon = $('team-play-icon');
  const chatsButton = $('team-open-chats');
  const phone = $('team-phone');
  const memoryCard = section.querySelector('.team-memory');
  const showDelivery = key => P.publishDelivery(section, key, phone, memoryCard, 'team');
  const pointer = $('team-pointer');
  const composer = $('team-composer');
  const composerText = $('team-composer-text');
  const resultButton = $('team-result-open');
  const announcement = $('team-announcement');
  const roleCopy = section.querySelectorAll('[data-team-copy-role]');
  let shownCopyRole = config.initialRole;
  const completed = new Set(roles.map(role => role.id));
  let roleId = config.initialRole;
  let view = 'chat';
  let stage = 'result';
  let saved = true;
  let playing = false;
  let elapsed = 0;
  let steps = [];
  let stepIndex = -1;
  let startFrom = null;
  let frame = 0;
  let lastTick = 0;
  let lastPaint = 0;
  let contentKey = '';
  let headerKey = '';
  let resumeWhenVisible = false;
  let inViewport = true;
  let showHint = false;
  let pointerTarget = null;

  const role = () => roleMap.get(roleId);
  const time = timestamp => esc(P.formatTime(timestamp));
  const thinkingMs = item => item.duration - writingMs;
  const canApply = () => roleId === memoryOwner || saved;
  const announce = text => { announcement.textContent = text; };
  const meta = (timestamp, outgoing = false) => `<span class="message-meta"><time>${time(timestamp)}</time>${outgoing ? icon('checks') : ''}</span>`;

  function teamDocument(item) {
    const previous = item.sourceScenario ? P.document(item.sourceScenario, 'after') : item;
    return {
      ...previous, botId: item.id, topic: item.topic, file: item.file,
      sourceNote: L.sourceNote, avatar: item.avatar, botName: item.name,
      result: {...previous.result, items: [...previous.result.items, {icon: 'arrow', title: L.nextStep, text: item.nextStep}]},
    };
  }

  function answerMarkup(item, text, streaming = false) {
    return `<div class="message in answer-message" data-message="team-answer"><p class="${streaming ? 'stream-caret' : ''}" data-team-answer>${esc(text)}</p>${streaming ? '' : P.metrics(item.contextPercent, item.duration)}${meta(item.answerAt)}</div>`;
  }

  function messages(item, currentStage, progress = item.duration, composing = false) {
    let html = item.sourceScenario ? P.history(item.sourceScenario) : '';
    if (composing) return html;
    html += `<div class="message out" data-message="team-request"><p>${esc(item.request)}</p>${meta(item.requestAt, true)}</div>`;
    if (currentStage === 'answer' && progress < thinkingMs(item)) {
      html += P.thinkingBubble(P.formatTime(item.requestAt), progress, thinkingMs(item));
    } else if (currentStage === 'answer' && progress < item.duration) {
      const length = Math.max(1, Math.ceil(item.response.length * (progress - thinkingMs(item)) / writingMs));
      html += answerMarkup(item, item.response.slice(0, length), true);
    } else if (currentStage !== 'prompt') {
      html += answerMarkup(item, item.response);
    }
    if (currentStage === 'result') {
      html += `<div class="message in revision-file-bubble" data-message="team-file"><button type="button" data-team-file="${esc(item.id)}" aria-label="${esc(item.resultAction)}: ${esc(item.file)}">${icon('file')}<span><strong>${esc(item.file)}</strong><small>HTML</small></span></button>${meta(item.answerAt + T.fileMs)}</div>`;
    }
    return html;
  }

  function currentPhase() {
    if (view !== 'chat') return view;
    if (steps[stepIndex]?.compose) return 'composing';
    if (stage !== 'answer') return stage;
    if (elapsed < thinkingMs(role())) return 'thinking';
    return elapsed < role().duration ? 'writing' : 'answer';
  }

  function updateMemory() {
    section.dataset.memory = saved ? 'saved' : 'pending';
    if (shownCopyRole !== roleId) {
      shownCopyRole = roleId;
      for (const text of roleCopy) {
        text.setAttribute('aria-hidden', String(text.dataset.teamCopyRole !== roleId));
      }
    }
    const applying = saved && completed.has(roleId);
    $('team-memory-state').textContent = saved
      ? (roleId !== memoryOwner && applying ? `${role().name} · ${L.memoryApplied.toLowerCase()}` : L.memorySaved)
      : (playing && roleId === memoryOwner && stage === 'answer' ? L.memorySaving : L.memoryPending);
    for (const avatar of $('team-memory-agents').children) {
      avatar.dataset.known = String(saved);
      const agent = roleMap.get(avatar.dataset.memoryRole);
      avatar.title = `${agent.name}: ${saved ? L.memoryAvailable : L.memoryNotSaved}`;
      avatar.setAttribute('aria-label', avatar.title);
    }
  }

  function updateClock() {
    const shownTime = view === 'chat'
      ? role().requestAt + (stage === 'result' ? role().duration + T.fileMs : stage === 'answer' ? elapsed : 0)
      : Math.max(0, ...roles.filter(item => completed.has(item.id)).map(item => item.answerAt + T.fileMs));
    $('team-time').textContent = P.formatTime(Math.max(Date.now(), shownTime));
  }

  function controls() {
    const item = role();
    const phase = currentPhase();
    section.dataset.role = roleId;
    section.dataset.view = view;
    section.dataset.stage = stage;
    section.dataset.phase = phase;
    section.dataset.playing = String(playing);
    const resumable = stepIndex >= 0 && stepIndex < steps.length;
    const playback = playing ? 'pause' : resumable ? 'resume' : 'play';
    if (playButton.dataset.playback !== playback) {
      playButton.dataset.playback = playback;
      for (const label of playLabels) {
        label.setAttribute('aria-hidden', String(label.dataset.playLabel !== playback));
      }
      playIcon.innerHTML = icon(playing ? 'pause' : 'play');
    }
    playButton.setAttribute('aria-pressed', String(playing));
    chatsButton.setAttribute('aria-pressed', String(view === 'bots'));
    const newHeader = P.phoneHeader(view, item, item, playing && ['thinking', 'writing'].includes(phase));
    if (newHeader !== headerKey) {
      header.innerHTML = newHeader;
      headerKey = newHeader;
    }
    for (const button of $('team-roles').children) {
      button.setAttribute('aria-pressed', String(button.dataset.teamRole === roleId));
    }
    for (const button of $('team-stages').children) {
      button.setAttribute('aria-pressed', String(view === 'chat' && button.dataset.teamStage === stage));
      button.disabled = button.dataset.teamStage !== 'prompt' && !canApply();
    }
    $('team-result-label').textContent = item.resultAction;
    composer.hidden = view !== 'chat';
    composer.classList.toggle('is-typing', phase === 'composing');
    composer.querySelector('.composer-action').innerHTML = icon(phase === 'composing' ? 'send' : 'mic');
    if (phase !== 'composing') composerText.textContent = window.AIDE_HERO.demo.labels.message;
    chat.classList.toggle('is-list', view === 'bots' || view === 'topics');
    chat.setAttribute('aria-label', view === 'chat' ? `${item.name}: ${item.topic}` : view === 'bots' ? L.chats : item.name);
    updateMemory();
    updateClock();
  }

  function render(force = false) {
    const phase = currentPhase();
    const key = [roleId, view, phase, saved, [...completed].join(',')].join(':');
    if (force || contentKey !== key) {
      contentKey = key;
      if (view === 'chat') {
        chat.innerHTML = `<div class="chat-log">${messages(role(), stage, elapsed, phase === 'composing')}</div>`;
      } else {
        chat.innerHTML = P.phoneList(view, {
          botId: roleId, activeTopic: roleId, highlightedBot: roleId,
          botItems: roles, scenarioItems: roles,
          timestamp: id => P.formatTime(completed.has(id) ? roleMap.get(id).answerAt : roleMap.get(id).requestAt),
          messages: item => messages(item, completed.has(item.id) ? 'result' : 'prompt'),
        });
      }
      controls();
      chat.scrollTop = view === 'chat' ? chat.scrollHeight : 0;
    } else if (phase === 'thinking') {
      P.updateThinking(chat, elapsed, thinkingMs(role()));
    } else if (phase === 'writing') {
      const length = Math.max(1, Math.ceil(role().response.length * (elapsed - thinkingMs(role())) / writingMs));
      chat.querySelector('[data-team-answer]').textContent = role().response.slice(0, length);
      chat.scrollTop = chat.scrollHeight;
    }
    if (phase === 'composing') {
      P.typeRequest(composerText, role().request, elapsed);
    }
    positionPointer();
    updateClock();
  }

  function positionPointer() {
    const next = steps[stepIndex + 1];
    let target = null;
    if (showHint || playing && ['bots', 'topics', 'all', 'result'].includes(currentPhase())) {
      if (view === 'bots') target = chat.querySelector('[data-bot].is-selected');
      else if (view === 'all') target = chat.querySelector('[data-scenario]');
      else if (view === 'topics' && next?.view !== 'bots') target = chat.querySelector('[data-scenario].is-selected');
      else if (view !== 'chat' || showHint || next?.view === 'topics') target = header.querySelector('.tg-back');
    }
    P.placePointer(pointer, target, phone, phone, target !== pointerTarget || pointer.hidden);
    pointerTarget = target;
  }

  function pause(automatic = false) {
    P.stopSound();
    showDelivery(null);
    cancelAnimationFrame(frame);
    frame = 0;
    if (automatic && playing) resumeWhenVisible = true;
    else if (!automatic) resumeWhenVisible = false;
    playing = false;
    controls();
    positionPointer();
  }

  P.registerTeamPause(() => { showHint = false; pause(); });

  function takeOver() {
    showHint = false;
    pause();
    P.stopVoice();
    steps = [];
    stepIndex = -1;
  }

  function completeAnswer() {
    completed.add(roleId);
    if (roleId === memoryOwner) saved = true;
  }

  function enterStep(index, elapsedMs = 0, playCue = true) {
    if (index >= steps.length) {
      showDelivery(null);
      playing = false;
      frame = 0;
      stepIndex = -1;
      steps = [];
      startFrom = 'compose';
      controls();
      positionPointer();
      announce(L.complete);
      return;
    }
    stepIndex = index;
    const next = steps[index];
    roleId = next.roleId;
    view = next.view;
    stage = next.stage;
    elapsed = elapsedMs;
    if (stage === 'result' || elapsedMs >= role().duration) completeAnswer();
    if (next.compose) composerText.textContent = '';
    render(true);
    if (playCue && next.cue) P.cue(next.cue);
    showDelivery(playCue && next.cue === 'file' ? roleId : null);
    if (view === 'chat' && stage === 'result') announce(`${role().name}. ${role().response} ${role().file}`);
  }

  function tick(now) {
    if (!playing) return;
    const previous = elapsed;
    elapsed += Math.min(250, now - lastTick);
    lastTick = now;
    const step = steps[stepIndex];
    const crossed = time => previous < time && elapsed >= time;
    if (view === 'chat' && stage === 'answer' && crossed(role().duration)) {
      completeAnswer();
      P.cue('receive');
    }
    if (!reducedMotion.matches && !pointer.hidden && crossed(1000)) P.cue('click');
    if (elapsed >= step.duration) {
      enterStep(stepIndex + 1);
    } else if (now - lastPaint >= 60) {
      lastPaint = now;
      render();
    }
    if (playing) frame = requestAnimationFrame(tick);
  }

  function resume() {
    if (stepIndex < 0) return;
    P.claimPlayback();
    showHint = false;
    if (!inViewport || document.hidden) {
      resumeWhenVisible = true;
      playing = false;
      controls();
      return;
    }
    resumeWhenVisible = false;
    playing = true;
    lastTick = performance.now();
    controls();
    positionPointer();
    frame = requestAnimationFrame(tick);
  }

  function start(restart = false) {
    const anchor = restart ? null : startFrom;
    const firstRole = anchor ? role() : roles[0];
    const startIndex = roles.indexOf(firstRole);
    const order = roles.slice(startIndex);
    takeOver();
    startFrom = null;
    P.claimPlayback();
    completed.clear();
    for (const earlier of roles.slice(0, startIndex)) completed.add(earlier.id);
    saved = startIndex > 0 || anchor === 'status' || anchor === 'file';
    if (reducedMotion.matches) {
      saved = true;
      order.forEach(item => completed.add(item.id));
      roleId = anchor ? firstRole.id : order.at(-1).id;
      view = 'chat';
      stage = 'result';
      elapsed = role().duration;
      startFrom = 'compose';
      render(true);
      announce(L.complete);
      return;
    }
    steps = order.flatMap(({id}, index) => [
      {roleId: id, view: 'bots', stage: 'prompt', duration: tourNavigationMs},
      {roleId: id, view: 'topics', stage: 'prompt', duration: tourNavigationMs},
      {roleId: id, view: 'chat', stage: 'prompt', compose: true, duration: P.typingDuration(roleMap.get(id).request)},
      {roleId: id, view: 'chat', stage: 'prompt', cue: 'send', duration: T.promptMs},
      {roleId: id, view: 'chat', stage: 'answer', cue: 'status', duration: roleMap.get(id).duration + T.fileMs},
      {roleId: id, view: 'chat', stage: 'result', cue: 'file', duration: T.resultMs},
      ...(index < order.length - 1 ? [{roleId: id, view: 'topics', stage: 'result', duration: tourNavigationMs}] : []),
    ]);
    if (anchor === 'all') {
      steps.unshift({roleId: firstRole.id, view: 'all', stage: 'prompt', duration: tourNavigationMs});
      steps.splice(1, 2);
    }
    const first = anchor === null ? 0 : steps.findIndex(step =>
      step.view === anchor || step.cue === anchor || (anchor === 'compose' && step.compose));
    const alreadyShown = ['send', 'status', 'file'].includes(anchor);
    enterStep(Math.max(0, first), anchor === 'status' ? firstRole.duration : 0, !alreadyShown);
    resume();
  }

  function selectRole(id, targetView = 'chat') {
    if (!roleMap.has(id)) return;
    takeOver();
    roleId = id;
    view = targetView;
    startFrom = targetView === 'chat' ? 'compose' : targetView;
    stage = completed.has(id) ? 'result' : 'prompt';
    elapsed = stage === 'result' ? role().duration : 0;
    render(true);
    announce(`${role().name}. ${role().description}. ${saved ? L.memoryAvailable : L.memoryPending}`);
  }

  $('team-roles').setAttribute('aria-label', L.roleGroup);
  $('team-roles').innerHTML = roles.map(item => `<button class="team-role" type="button" data-team-role="${esc(item.id)}" aria-pressed="${item.id === roleId}" aria-controls="team-header team-chat"><img class="team-role-avatar" src="${esc(item.avatar)}" alt="" width="64" height="64"><span class="team-role-copy"><strong>${esc(item.name)}</strong><span>${esc(item.description)}</span></span><span class="team-role-indicator" aria-hidden="true"></span></button>`).join('');
  $('team-memory-agents').innerHTML = roles.map(item => `<span class="team-memory-agent" role="img" data-memory-role="${esc(item.id)}"><img src="${esc(item.avatar)}" alt="" width="28" height="28"></span>`).join('');
  $('team-stages').setAttribute('aria-label', L.stages);
  $('team-stages').innerHTML = ['prompt', 'answer', 'result'].map(value => `<button type="button" data-team-stage="${value}" aria-pressed="false" aria-controls="team-chat">${esc({prompt: L.prompt, answer: L.answer, result: L.done}[value])}</button>`).join('');
  for (const label of playLabels) label.textContent = L[label.dataset.playLabel];
  $('team-replay').setAttribute('aria-label', L.replay);

  playButton.addEventListener('click', () => {
    if (playing) { showHint = true; pause(); }
    else if (stepIndex >= 0) resume();
    else start();
    if (resumeWhenVisible) $('team-phone').scrollIntoView({behavior: reducedMotion.matches ? 'auto' : 'smooth', block: 'center'});
  });
  $('team-replay').addEventListener('click', () => {
    start(true);
    if (resumeWhenVisible) $('team-phone').scrollIntoView({behavior: reducedMotion.matches ? 'auto' : 'smooth', block: 'center'});
  });
  chatsButton.addEventListener('click', () => {
    selectRole(roleId, 'bots');
    chat.focus({preventScroll: true});
    phone.scrollIntoView({block: 'nearest'});
  });
  const openResult = item => { pause(); P.openDocument(teamDocument(item)); };
  resultButton.addEventListener('click', () => openResult(role()));

  section.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.dataset.teamRole) return selectRole(button.dataset.teamRole);
    if (button.dataset.teamStage) {
      if (button.disabled) return;
      takeOver();
      view = 'chat';
      stage = button.dataset.teamStage;
      startFrom = {prompt: 'send', answer: 'status', result: 'file'}[stage];
      elapsed = stage === 'prompt' ? 0 : role().duration;
      if (stage !== 'prompt') completeAnswer();
      render(true);
      if (stage === 'result') showDelivery(roleId);
      if (stage !== 'prompt') announce(`${role().name}. ${role().response}`);
      return;
    }
    if (button.dataset.teamFile) return openResult(roleMap.get(button.dataset.teamFile));
    if (button.dataset.revisionFile) {
      pause();
      return P.openDocument(P.document(button.dataset.documentTopic, button.dataset.revisionFile));
    }
    if (button.dataset.action === 'voice-play') {
      pause();
      return P.playVoice(button.dataset.voiceTopic, button.closest('.voice-message'));
    }
    if (button.dataset.bot || button.dataset.scenario) {
      selectRole(button.dataset.bot ?? button.dataset.scenario, button.dataset.bot ? 'topics' : 'chat');
      header.querySelector('.tg-back')?.focus({preventScroll: true});
      return;
    }
    if (['back', 'topics', 'all'].includes(button.dataset.action)) {
      takeOver();
      const action = button.dataset.action;
      view = action === 'all' ? 'all' : action === 'topics' ? 'topics' : view === 'topics' ? 'bots' : 'topics';
      startFrom = view;
      render(true);
      (header.querySelector('.tg-back') ?? chat.querySelector('[data-bot]'))?.focus({preventScroll: true});
    }
  });

  $('team-roles').addEventListener('keydown', event => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const buttons = [...$('team-roles').children];
    const current = buttons.indexOf(document.activeElement);
    if (current < 0) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (current + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
    buttons[next].focus();
    selectRole(buttons[next].dataset.teamRole);
  });

  // User scrolling or opening a file must never race an automatic page change.
  chat.addEventListener('wheel', () => { if (playing) pause(); }, {passive: true});
  chat.addEventListener('touchstart', () => { if (playing) pause(); }, {passive: true});
  if ('IntersectionObserver' in window) {
    new IntersectionObserver(([entry]) => {
      inViewport = entry.isIntersecting;
      if (!inViewport) pause(true);
      else if (resumeWhenVisible && !document.hidden) resume();
    }, {threshold: 0.1}).observe($('team-phone'));
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) pause(true);
    else if (resumeWhenVisible && inViewport) resume();
  });
  reducedMotion.addEventListener('change', () => {
    if (!reducedMotion.matches) return;
    takeOver();
    stage = canApply() ? 'result' : 'prompt';
    if (stage === 'result') completeAnswer();
    elapsed = role().duration;
    render(true);
  });
  window.addEventListener('resize', positionPointer);
  window.addEventListener('pagehide', () => pause());
  window.setInterval(updateClock, 1000);
  render(true);
})();
