const TIMESLICE_MS = 250;
const SPEECH_START_RMS = 0.028;
const SPEECH_QUIET_RMS = 0.016;
const SPEECH_START_FRAMES = 2;
const MIN_VOICED_MS = 160;
const END_SILENCE_MS = 900;
const MAX_CLIP_MS = 15_000;

function asError(value, fallback = 'Voice session failed.') {
  if (value instanceof Error) return value;
  const error = new Error(fallback);
  if (value !== undefined) error.cause = value;
  return error;
}

function now() {
  return globalThis.performance?.now?.() ?? Date.now();
}

function requestFrame(callback) {
  if (typeof globalThis.requestAnimationFrame === 'function') {
    return {kind: 'raf', id: globalThis.requestAnimationFrame(callback)};
  }
  return {kind: 'timeout', id: globalThis.setTimeout(() => callback(now()), 50)};
}

function cancelFrame(frame) {
  if (!frame) return;
  if (frame.kind === 'raf') globalThis.cancelAnimationFrame?.(frame.id);
  else globalThis.clearTimeout(frame.id);
}

/**
 * Capture short speech turns from the local microphone without sending audio
 * anywhere. `onClip` receives one Blob, then the session pauses until listen().
 */
export function createVoiceSession({mimeType, onClip, onStatus, onError, onLevel} = {}) {
  let closed = false;
  let started = false;
  let startPromise;
  let state = 'idle';
  let generation = 0;
  let errorReported = false;

  let stream;
  let audioContext;
  let source;
  let analyser;
  let samples;
  let recorder;
  let animationFrame;
  let clipLimit;

  let clipChunks = [];
  let aboveStartFrames = 0;
  let clipStartedAt = 0;
  let lastVoiceAt = 0;
  let lastMeasuredAt = 0;
  let voicedMs = 0;
  let smoothedLevel = 0;

  function notifyLevel(value, token) {
    if (typeof onLevel !== 'function' || closed || token !== generation) return;
    try {
      onLevel(value);
    } catch (error) {
      fail(error, token);
    }
  }

  function notifyStatus(value, token) {
    if (typeof onStatus !== 'function' || closed || token !== generation) return;
    try {
      onStatus(value);
    } catch (error) {
      fail(error, token);
    }
  }

  function reportError(error) {
    if (typeof onError !== 'function') return;
    try {
      onError(asError(error));
    } catch {
      // A consumer callback must not break microphone cleanup.
    }
  }

  function setTracksEnabled(enabled) {
    for (const track of stream?.getAudioTracks?.() ?? []) {
      if (track.readyState === 'live') track.enabled = enabled;
    }
  }

  function clearAudioBuffers() {
    clearTimeout(clipLimit);
    clipLimit = undefined;
    clipChunks = [];
    aboveStartFrames = 0;
    voicedMs = 0;
  }

  function disconnectSource() {
    try { source?.disconnect(); } catch { /* Already disconnected. */ }
    source = undefined;
    analyser = undefined;
    samples = undefined;
  }

  function closeAudioContext(context = audioContext) {
    if (audioContext === context) audioContext = undefined;
    if (context && context.state !== 'closed') {
      void context.close().catch(() => {});
    }
  }

  function stopRecorder(recorderToStop) {
    if (!recorderToStop || recorderToStop.state === 'inactive') return;
    try { recorderToStop.stop(); } catch { /* It may have stopped already. */ }
  }

  function pauseInternal() {
    generation += 1;
    state = 'paused';
    cancelFrame(animationFrame);
    animationFrame = undefined;
    setTracksEnabled(false);
    const previousRecorder = recorder;
    recorder = undefined;
    stopRecorder(previousRecorder);
    clearAudioBuffers();
    smoothedLevel = 0;
    try { onLevel?.(0); } catch { /* Cleanup should not depend on the UI. */ }
  }

  function fail(error, token) {
    if (closed || token !== generation || errorReported) return;
    errorReported = true;
    pauseInternal();
    reportError(error);
  }

  function createRecorder(token) {
    if (typeof globalThis.MediaRecorder !== 'function') {
      throw new Error('This browser cannot record microphone audio.');
    }

    let nextRecorder;
    if (mimeType) {
      try { nextRecorder = new MediaRecorder(stream, {mimeType}); } catch { /* Use the browser default. */ }
    }
    if (!nextRecorder) nextRecorder = new MediaRecorder(stream);

    nextRecorder.addEventListener('dataavailable', (event) => {
      const data = event.data;
      if (closed || token !== generation || !data?.size) return;
      if (state === 'recording' || state === 'finalizing') clipChunks.push(data);
    });

    nextRecorder.addEventListener('error', (event) => {
      if (closed || token !== generation) return;
      fail(event.error || new Error('Microphone recording failed.'), token);
    });

    nextRecorder.addEventListener('stop', () => {
      if (closed || token !== generation || recorder !== nextRecorder) return;
      fail(new Error('Microphone recording stopped unexpectedly.'), token);
    });

    nextRecorder.start(TIMESLICE_MS);
    recorder = nextRecorder;
  }

  function beginClip(token, detectedAt) {
    if (closed || token !== generation || state !== 'listening') return;
    clipChunks = [];
    aboveStartFrames = 0;
    clipStartedAt = detectedAt;
    lastVoiceAt = detectedAt;
    lastMeasuredAt = detectedAt;
    state = 'recording';
    try {
      createRecorder(token);
      clipLimit = setTimeout(() => void finishClip(token), MAX_CLIP_MS);
    } catch (error) {
      fail(error, token);
      return;
    }
    notifyStatus('recording', token);
  }

  function waitForRecorderStop(recorderToStop) {
    return new Promise((resolve, reject) => {
      if (!recorderToStop || recorderToStop.state === 'inactive') {
        resolve();
        return;
      }
      const onStop = () => resolve();
      recorderToStop.addEventListener('stop', onStop, {once: true});
      try {
        recorderToStop.stop();
      } catch (error) {
        recorderToStop.removeEventListener('stop', onStop);
        reject(error);
      }
    });
  }

  async function finishClip(token) {
    if (closed || token !== generation || state !== 'recording') return;
    state = 'finalizing';
    clearTimeout(clipLimit);
    clipLimit = undefined;
    cancelFrame(animationFrame);
    animationFrame = undefined;
    const finishingRecorder = recorder;
    recorder = undefined;

    try {
      await waitForRecorderStop(finishingRecorder);
    } catch (error) {
      fail(error, token);
      return;
    }

    if (closed || token !== generation || state !== 'finalizing') return;
    setTracksEnabled(false);
    state = 'paused';
    const chunks = clipChunks;
    clipChunks = [];
    smoothedLevel = 0;
    notifyLevel(0, token);

    // A short click can open the recorder, but needs sustained sound before upload.
    if (voicedMs < MIN_VOICED_MS || !chunks.length) {
      listen();
      return;
    }
    const type = finishingRecorder?.mimeType || mimeType || chunks.find((chunk) => chunk.type)?.type || '';
    const blob = new Blob(chunks, type ? {type} : undefined);
    if (!blob.size) {
      fail(new Error('No microphone audio was captured.'), token);
      return;
    }

    if (typeof onClip === 'function') {
      try {
        const result = onClip(blob);
        if (result && typeof result.then === 'function') {
          void result.catch((error) => fail(error, token));
        }
      } catch (error) {
        fail(error, token);
      }
    }
  }

  function measure(token) {
    if (closed || token !== generation || !['listening', 'recording'].includes(state)) return;
    if (!analyser || !samples) {
      fail(new Error('Microphone analysis is unavailable.'), token);
      return;
    }

    analyser.getFloatTimeDomainData(samples);
    let power = 0;
    for (const sample of samples) power += sample * sample;
    const rms = Math.sqrt(power / samples.length);
    const scaledLevel = Math.min(1, rms * 12);
    smoothedLevel += (scaledLevel - smoothedLevel) * 0.35;
    notifyLevel(smoothedLevel, token);
    if (closed || token !== generation) return;

    const time = now();
    if (state === 'listening') {
      aboveStartFrames = rms >= SPEECH_START_RMS ? aboveStartFrames + 1 : 0;
      if (aboveStartFrames >= SPEECH_START_FRAMES) beginClip(token, time);
    } else if (state === 'recording') {
      if (rms >= SPEECH_QUIET_RMS) {
        voicedMs += Math.min(time - lastMeasuredAt, 50);
        lastVoiceAt = time;
      }
      lastMeasuredAt = time;
      if (time - clipStartedAt >= MAX_CLIP_MS || time - lastVoiceAt >= END_SILENCE_MS) {
        void finishClip(token);
      }
    }

    if (token === generation && ['listening', 'recording'].includes(state)) {
      animationFrame = requestFrame(() => measure(token));
    }
  }

  function listen() {
    if (closed || errorReported || !started || ['starting', 'listening', 'recording', 'finalizing'].includes(state)) return;
    const token = ++generation;
    clearAudioBuffers();
    state = 'listening';
    setTracksEnabled(true);

    if (audioContext?.state === 'suspended') {
      void audioContext.resume().catch((error) => fail(error, token));
    }

    try {
      notifyStatus('listening', token);
      if (token === generation && state === 'listening') {
        animationFrame = requestFrame(() => measure(token));
      }
    } catch (error) {
      fail(error, token);
    }
  }

  function start() {
    if (closed) return Promise.reject(new Error('Voice session is closed.'));
    if (started) {
      listen();
      return Promise.resolve();
    }
    if (startPromise) return startPromise;

    const token = ++generation;
    state = 'starting';
    const task = (async () => {
      const mediaDevices = globalThis.navigator?.mediaDevices;
      if (!mediaDevices?.getUserMedia) throw new Error('Microphone access is unavailable.');
      const AudioContextType = globalThis.AudioContext || globalThis.webkitAudioContext;
      if (!AudioContextType) throw new Error('Web Audio is unavailable in this browser.');

      const context = new AudioContextType();
      audioContext = context;
      await context.resume();
      if (closed || token !== generation) {
        closeAudioContext(context);
        return;
      }

      const microphone = await mediaDevices.getUserMedia({
        audio: {channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true},
      });
      if (closed || token !== generation) {
        microphone.getTracks().forEach((track) => track.stop());
        closeAudioContext(context);
        return;
      }

      stream = microphone;
      setTracksEnabled(false);
      source = context.createMediaStreamSource(microphone);
      analyser = context.createAnalyser();
      analyser.fftSize = 2048;
      analyser.smoothingTimeConstant = 0.15;
      samples = new Float32Array(analyser.fftSize);
      source.connect(analyser);
      started = true;
      state = 'paused';
      listen();
    })();

    const pending = task.catch((error) => {
      if (closed || token !== generation) return;
      setTracksEnabled(false);
      stream?.getTracks().forEach((track) => track.stop());
      stream = undefined;
      disconnectSource();
      closeAudioContext();
      started = false;
      fail(error, token);
      throw asError(error);
    }).finally(() => {
      if (startPromise === pending) startPromise = undefined;
    });
    startPromise = pending;
    return pending;
  }

  function pause() {
    if (closed) return;
    pauseInternal();
  }

  function close() {
    if (closed) return;
    closed = true;
    generation += 1;
    state = 'closed';
    cancelFrame(animationFrame);
    animationFrame = undefined;
    const previousRecorder = recorder;
    recorder = undefined;
    stopRecorder(previousRecorder);
    clearAudioBuffers();
    setTracksEnabled(false);
    stream?.getTracks().forEach((track) => track.stop());
    stream = undefined;
    disconnectSource();
    closeAudioContext();
    started = false;
    smoothedLevel = 0;
    try { onLevel?.(0); } catch { /* Closing must always release resources. */ }
  }

  return {start, listen, pause, close};
}
