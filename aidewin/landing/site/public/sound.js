/* Original UI sounds and local demo recordings. The scenario owns when each cue plays. */
(() => {
  'use strict';
  const notes = {
    record: [[0, 680, 430, .15, .12]],
    // A short pop under a light, rising tap.
    send: [[0, 470, 280, .065, .16], [.014, 670, 1020, .105, .085]],
    click: [[0, 720, 400, .044, .075]],
    status: [[0, 960, 710, .085, .08]],
    // Two soft notes with a quieter overtone on the second strike.
    receive: [[0, 830, 805, .12, .14], [.073, 1100, 1060, .22, .115], [.073, 2160, 2100, .09, .025]],
    file: [[0, 880, 880, .12, .13], [.09, 1318, 1318, .18, .12]],
  };
  window.createAideSound = keyboardUrl => {
    const buffers = new Map();
    const sources = new Map();
    const voiceRequests = new Map();
    let context;
    let output;
    let keyTap;
    let enabled = false;

    function stop(channel) {
      voiceRequests.delete(channel);
      for (const source of sources.get(channel) ?? []) source.stop();
      sources.delete(channel);
    }

    function start(channel, source, when, offset = 0) {
      if (!sources.has(channel)) sources.set(channel, new Set());
      const group = sources.get(channel);
      group.add(source);
      source.onended = () => group.delete(source);
      source.start(when, offset);
    }

    function prepare(url) {
      if (!url || buffers.has(url)) return;
      const buffer = fetch(url).then(response => {
        if (!response.ok) throw new Error('Voice recording unavailable');
        return response.arrayBuffer();
      }).then(bytes => context.decodeAudioData(bytes)).catch(() => {
        buffers.delete(url);
        return null;
      });
      buffers.set(url, buffer);
    }

    async function enable(urls) {
      const Audio = window.AudioContext || window.webkitAudioContext;
      if (!Audio) return false;
      try {
        if (!context) {
          context = new Audio();
          output = context.createGain();
          output.gain.value = .75;
          output.connect(context.destination);
        }
        await context.resume();
        enabled = context.state === 'running';
      } catch {
        return false;
      }
      if (enabled) {
        urls.forEach(prepare);
        prepare(keyboardUrl);
        buffers.get(keyboardUrl)?.then(buffer => { keyTap = buffer; });
      }
      return enabled;
    }

    function mute() {
      enabled = false;
      for (const channel of new Set([...sources.keys(), ...voiceRequests.keys()])) stop(channel);
    }

    function cue(channel, name) {
      if (!enabled || context.state !== 'running') return;
      const time = context.currentTime;
      if (name === 'key') {
        if (!keyTap) return;
        const source = context.createBufferSource();
        source.buffer = keyTap;
        source.connect(output);
        start(channel, source, time);
        return;
      }
      for (const [delay, from, to, duration, volume] of notes[name]) {
        const at = time + delay;
        const source = context.createOscillator();
        const gain = context.createGain();
        source.frequency.setValueAtTime(from, at);
        source.frequency.exponentialRampToValueAtTime(to, at + duration);
        gain.gain.setValueAtTime(.0001, at);
        gain.gain.exponentialRampToValueAtTime(volume, at + .008);
        gain.gain.exponentialRampToValueAtTime(.0001, at + duration);
        source.connect(gain).connect(output);
        start(channel, source, at);
        source.stop(at + duration);
      }
    }

    async function voice(channel, recording, offset) {
      if (!enabled || !recording) return;
      const url = recording.voiceAudio;
      if (!url) return;
      const request = Symbol();
      voiceRequests.set(channel, request);
      const requestedAt = performance.now();
      prepare(url);
      const buffer = await buffers.get(url);
      if (!buffer || !enabled || voiceRequests.get(channel) !== request || context.state !== 'running') return;
      const position = offset + (performance.now() - requestedAt) / 1000;
      if (position >= buffer.duration) return;
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(output);
      start(channel, source, context.currentTime + Math.max(0, -position), Math.max(0, position));
    }

    return {enable, mute, cue, voice, stop, get enabled() { return enabled; }};
  };
})();

/* Manual playback of one sent voice message. Scripted scenes use createAideSound
 * above and keep their own timeline position. A viewport pause keeps this media
 * element, including its native currentTime, without leaving it audible in the page.
 */
(() => {
  'use strict';
  window.createAideVoicePreview = ({ showState, unavailable }) => {
    const paused = new WeakMap();
    let active;

    function stop(remember = false) {
      if (!active) return;
      const { audio, message, url, events, timer } = active;
      active = undefined;
      events.abort();
      clearTimeout(timer);
      audio.pause();
      audio.remove();
      if (remember) paused.set(message, { audio, url });
      showState(message, 'idle');
    }

    function play(message, url) {
      const toggled = active?.message === message;
      stop();
      if (!message || toggled) return;
      message.querySelector('.voice-error')?.remove();
      if (!url) return unavailable(message);

      const saved = paused.get(message);
      paused.delete(message);
      const audio = saved?.url === url ? saved.audio : document.createElement('audio');
      if (audio !== saved?.audio) audio.src = url;
      audio.hidden = true;
      const events = new AbortController();
      const run = active = { audio, message, url, section: message.closest('[data-motion]'), events };
      const finish = () => { if (active === run) stop(); };
      const fail = () => {
        if (active !== run) return;
        finish();
        unavailable(message);
      };
      const loading = () => {
        if (active !== run) return;
        clearTimeout(run.timer);
        showState(message, 'loading');
        run.timer = setTimeout(fail, 8000);
      };
      const options = { signal: events.signal };
      audio.addEventListener('playing', () => {
        clearTimeout(run.timer);
        showState(message, 'playing');
      }, options);
      audio.addEventListener('waiting', loading, options);
      audio.addEventListener('pause', () => { if (audio.paused) finish(); }, options);
      audio.addEventListener('ended', finish, options);
      audio.addEventListener('error', fail, options);
      document.body.append(audio);
      loading();
      audio.play().catch(fail);
    }

    return {
      play,
      stop: () => stop(),
      pause: section => { if (active && (!section || section === active.section)) stop(true); },
    };
  };
})();
