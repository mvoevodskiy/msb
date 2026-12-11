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
    let spokenChannel;
    let enabled = false;

    function stop(channel) {
      if (spokenChannel === channel) {
        window.speechSynthesis.cancel();
        spokenChannel = undefined;
      }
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
      if (spokenChannel) stop(spokenChannel);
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
      const locale = document.documentElement.lang;
      if (locale !== 'ru') {
        // Only the Russian demo has prerecorded audio. Keep the local transcript
        // when the browser has no matching speech voice.
        if (offset > .5 || !window.speechSynthesis || !window.SpeechSynthesisUtterance) return;
        const voice = window.speechSynthesis.getVoices().find(v => v.lang.split('-')[0] === locale);
        if (!voice) return;
        const speech = new SpeechSynthesisUtterance(recording.voice);
        speech.lang = locale;
        speech.voice = voice;
        spokenChannel = channel;
        window.speechSynthesis.speak(speech);
        return;
      }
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
