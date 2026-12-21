import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('../landing/site/public/sound.js', import.meta.url), 'utf8');

test('mute stops an active recording and cancels pending playback across re-enable', async () => {
  const started = [], stopped = [];
  let releaseDownload;
  const pending = new Promise(resolve => { releaseDownload = resolve; });
  const response = { ok: true, arrayBuffer: async () => new ArrayBuffer(0) };
  const window = { AudioContext: class {
    state = 'running';
    currentTime = 0;
    resume() {}
    createGain() { return { gain: {}, connect() {} }; }
    decodeAudioData() { return { duration: 4 }; }
    createBufferSource() {
      return { connect() {}, start() { started.push(this); }, stop() { stopped.push(this); } };
    }
  } };
  runInNewContext(script, { window, performance, fetch: url => url === 'pending.mp3' ? pending : Promise.resolve(response) });
  const sound = window.createAideSound();
  assert.equal(await sound.enable([]), true);
  await sound.voice('hero', { voiceAudio: 'active.mp3' }, 0);
  const late = sound.voice('onboarding', { voiceAudio: 'pending.mp3' }, 0);
  assert.equal(started.length, 1);

  sound.mute();
  assert.equal(sound.enabled, false);
  assert.deepEqual(stopped, started);
  await sound.enable([]);
  releaseDownload(response);
  await late;
  assert.equal(started.length, 1, 're-enabling must not restart the cancelled request');
  await sound.voice('onboarding', { voiceAudio: 'pending.mp3' }, 0);
  assert.equal(started.length, 2, 'an explicit new playback request still works');
});
