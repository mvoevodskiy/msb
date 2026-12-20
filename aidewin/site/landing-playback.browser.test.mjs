import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createSite } from './server.mjs';

const browserTests = process.env.AIDE_BROWSER_TEST === '1';
const scenes = [
  {name: 'hero', section: '#hero-main', play: '#start-demo', replay: '#start-demo', initial: 'bots',
    final: 'result', active: 'paused', value: 'false'},
  {name: 'revision', section: '#revision', play: '#revision-play', replay: '#revision-play', initial: 'bots',
    final: 'after', active: 'playing', value: 'true'},
  {name: 'team', section: '#team', play: '#team-play', replay: '#team-replay', initial: 'bots',
    final: 'result', active: 'playing', value: 'true'},
  {name: 'onboarding', section: '#onboarding', play: '#onboarding-play', replay: '#onboarding-replay', initial: 'greeting',
    final: 'complete', active: 'playing', value: 'true'},
];

async function fixture(t, { viewport = { width: 1440, height: 900 }, captureAudio = false } = {}) {
  const require = createRequire(new URL('../../.msb/bot/package.json', import.meta.url));
  const { chromium } = require('playwright');
  const { server } = createSite({ preview: true });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const base = 'http://127.0.0.1:' + server.address().port;
  // Keep the production timings but sample the virtual animation clock about
  // ten times per second; displaying every frame is unnecessary here.
  const html = (await (await fetch(base + '/')).text()).replace('</head>', `<script>
    window.requestAnimationFrame = callback => setTimeout(() => callback(performance.now()), 96);
    window.cancelAnimationFrame = clearTimeout;
  </script></head>`);
  const channel = process.env.AIDE_BROWSER_CHANNEL;
  const browser = await chromium.launch({ ...(channel ? { channel } : {}), headless: true, args: ['--mute-audio', '--autoplay-policy=no-user-gesture-required'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport });
  await context.route('**/*', route => {
    if (route.request().url() === base + '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html });
    return route.request().url().startsWith(base + '/') ? route.continue() : route.abort();
  });
  if (captureAudio) await context.addInitScript(() => {
    window.demoRecordings = [];
    const sources = new WeakMap();
    const prototype = AudioBufferSourceNode.prototype;
    const start = prototype.start;
    const stop = prototype.stop;
    prototype.start = function (when, offset) {
      if (this.buffer.duration > 1) {
        const event = { offset, stopped: false };
        sources.set(this, event);
        window.demoRecordings.push(event);
      }
      return start.apply(this, arguments);
    };
    prototype.stop = function () {
      const event = sources.get(this);
      if (event) event.stopped = true;
      return stop.apply(this, arguments);
    };
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, [], 'no uncaught browser errors'));
  await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
  await page.clock.pauseAt(new Date('2026-01-01T00:00:05Z'));
  await page.goto(base + '/', { waitUntil: 'load' });
  // Scripted interactions keep native viewport rendering, but not smooth scrolling.
  await page.addStyleTag({ content: 'html {scroll-behavior: auto !important}' });
  return page;
}

function click(page, selector) {
  return page.locator(selector).first().evaluate(button => button.click());
}

function scrollTo(page, selector) {
  return page.locator(selector).first().evaluate(element => element.scrollIntoView({ block: 'center', behavior: 'instant' }));
}

function state(page, scene) {
  return page.locator(scene.section).evaluate((section, {active, value, name}) => ({
    playing: section.dataset[active] === value,
    view: section.dataset.view,
    phase: section.dataset.phase ?? section.dataset.stage,
    scenario: section.dataset.scenario ?? section.dataset.role,
    cursor: name === 'hero' ? window.AIDE_DEMO_STATE.cursorMs : undefined,
  }), scene);
}

for (const scene of scenes) {
  test(`${scene.name}: one full pass holds the final result until explicit replay`, {
    skip: !browserTests, timeout: 60_000,
  }, async t => {
    const page = await fixture(t);
    await scrollTo(page, scene.play);
    // Hero has an existing initial autoplay. The others start only on click.
    if (scene.name === 'hero') await page.clock.runFor(1100);
    else await click(page, scene.play);
    assert.equal((await state(page, scene)).playing, true);
    await page.clock.runFor(scene.name === 'onboarding' ? 240_000 : 120_000);
    const result = await state(page, scene);
    assert.equal(result.playing, false);
    assert.equal(result.phase, scene.final);
    if (scene.name !== 'onboarding') assert.equal(result.view, 'chat');
    await scrollPast(page, scene.section, 'down');
    await delay(70);
    await scrollTo(page, scene.replay);
    await page.clock.runFor(10_000);
    assert.deepEqual(await state(page, scene), result);
    await scrollTo(page, scene.replay);
    await click(page, scene.replay);
    const started = await state(page, scene);
    assert.equal(started.playing, true);
    assert.equal(started.view ?? started.phase, scene.initial);
  });
}

async function until(read, predicate, message) {
  const deadline = Date.now() + 3000;
  for (;;) {
    const value = await read();
    if (predicate(value)) return value;
    assert.ok(Date.now() < deadline, `${message}: ${JSON.stringify(value)}`);
    await delay(20);
  }
}

function scrollPast(page, section, direction, remaining = -80) {
  return page.locator(section).evaluate((element, {direction, remaining}) => {
    const box = element.getBoundingClientRect();
    const top = window.scrollY + (direction === 'down' ? box.bottom - remaining : box.top - innerHeight + remaining);
    window.scrollTo({ top, behavior: 'instant' });
  }, {direction, remaining});
}

function visiblePixels(page, section) {
  return page.locator(section).evaluate(element => {
    const {top, bottom} = element.getBoundingClientRect();
    return Math.max(0, Math.min(bottom, innerHeight) - Math.max(top, 0));
  });
}

for (const scene of scenes) {
  test(`${scene.name}: a full section exit pauses until the play button is pressed`, {
    skip: !browserTests, timeout: 30_000,
  }, async t => {
    const page = await fixture(t);
    const runState = () => state(page, scene);
    for (const direction of scene.name === 'hero' ? ['down'] : ['down', 'up']) {
      await scrollTo(page, scene.play);
      if (!(await runState()).playing) await click(page, scene.play);
      await until(runState, value => value.playing, 'run started');
      await page.clock.runFor(400);
      assert.equal((await runState()).playing, true);
      await scrollPast(page, scene.section, direction, 20);
      assert.ok(await visiblePixels(page, scene.section) > 0);
      await delay(120); // Let real viewport intersection notifications reach the page.
      assert.equal((await runState()).playing, true, 'a visible edge must not pause');
      await scrollPast(page, scene.section, direction);
      assert.equal(await visiblePixels(page, scene.section), 0);
      const paused = await until(runState, value => !value.playing, 'full section exit');
      await page.clock.runFor(2900);
      assert.deepEqual(await runState(), paused, 'nothing advances off-screen');
      await scrollTo(page, scene.play);
      await delay(120);
      await page.clock.runFor(1200);
      assert.deepEqual(await runState(), paused, 'return alone must leave the scene paused');
      await click(page, scene.play);
      assert.deepEqual(await runState(), { ...paused, playing: true }, 'continues the same step');
    }
    await click(page, scene.play);
    assert.equal((await runState()).playing, false);
    await scrollPast(page, scene.section, 'down');
    await delay(60);
    await scrollTo(page, scene.play);
    await page.clock.runFor(1200);
    assert.equal((await runState()).playing, false, 'scrolling cannot restart a manually paused scene');
  });
}

for (const scene of scenes) {
  test(`${scene.name}: a voice message really pauses and can continue at the same position`, {
    skip: !browserTests, timeout: 32_000,
  }, async t => {
    const page = await fixture(t, scene.name === 'onboarding' ? { viewport: { width: 390, height: 844 } } : {});
    if (scene.name === 'hero') await click(page, '#step-prompt');
    if (scene.name === 'onboarding') {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await click(page, scene.play);
    }
    const selector = `${scene.section} .voice-play`;
    await scrollTo(page, selector + ':first-of-type');
    await click(page, '#demo-sound');
    await until(() => page.locator('#demo-sound').getAttribute('aria-pressed'), value => value === 'true', 'sound enabled');
    await click(page, selector);
    const readAudio = () => page.evaluate(() => {
      const audio = window.testRecording;
      return {paused: audio.paused, time: audio.currentTime, attached: audio.isConnected};
    });
    await until(() => page.locator(`${scene.section} .voice-message.is-speaking`).count(), Boolean, 'voice started');
    await page.evaluate(() => { window.testRecording = document.querySelector('body > audio[src]'); });
    await until(readAudio, value => !value.paused && value.time > .15, 'audio advanced');
    const direction = ['hero', 'team'].includes(scene.name) ? 'down' : 'up';
    await scrollPast(page, scene.section, direction);
    assert.equal(await visiblePixels(page, scene.section), 0);
    const paused = await until(readAudio, value => value.paused, 'native media paused');
    await delay(150);
    assert.deepEqual(await readAudio(), paused);
    assert.equal(await page.locator('#demo-sound').getAttribute('aria-pressed'), 'true', 'pause is not mute');
    await scrollTo(page, selector + ':first-of-type');
    await delay(120);
    assert.deepEqual(await readAudio(), paused, 'return alone must not start a voice message');
    await click(page, selector);
    await until(readAudio, value => !value.paused && value.time > paused.time, 'same media element continued');
    // Advance to a real ended event, without relying on HTTP byte-range seeks.
    await page.evaluate(() => { window.testRecording.playbackRate = 4; });
    await until(readAudio, value => value.paused && !value.attached, 'track ends and is removed');
    assert.equal(await page.locator('body > audio[src]').count(), 0);
    await click(page, selector);
    await until(() => page.locator(`${scene.section} .voice-message.is-speaking`).count(), Boolean, 'manual replay started');
    await page.evaluate(() => { window.testRecording = document.querySelector('body > audio[src]'); });
    assert.ok((await readAudio()).time < 1, 'manual replay starts from the beginning');
    await click(page, '#demo-sound');
    await until(readAudio, value => value.paused, 'mute stops a resumed voice');
    assert.equal(await page.locator('#demo-sound').getAttribute('aria-pressed'), 'false');
    await click(page, '#demo-sound');
    await until(() => page.locator('#demo-sound').getAttribute('aria-pressed'), value => value === 'true', 'sound re-enabled');
    assert.equal((await readAudio()).paused, true, 'unmute must not replay the voice message');
  });
}

for (const scene of [scenes[0], scenes[3]]) {
  test(`${scene.name}: the scripted recording is stopped off-screen and resumed at its elapsed offset`, {
    skip: !browserTests, timeout: 35_000,
  }, async t => {
    const page = await fixture(t, { captureAudio: true });
    const recordings = () => page.evaluate(() => window.demoRecordings);
    const runningState = () => state(page, scene);
    await scrollTo(page, scene.play);
    await click(page, '#demo-sound');
    await until(() => page.locator('#demo-sound').getAttribute('aria-pressed'), value => value === 'true', 'sound enabled');
    await click(page, scene.play);
    if (scene.name === 'hero') await page.clock.runFor(5100);
    else {
      for (let elapsed = 0; elapsed < 105_000 && (await runningState()).phase !== 'record'; elapsed += 1500) {
        await page.clock.runFor(1500);
      }
      assert.equal((await runningState()).phase, 'record');
      await page.clock.runFor(1350);
    }
    await until(recordings, list => list.length === 1 && !list[0].stopped, 'scripted recording started');
    await scrollPast(page, scene.section, 'down');
    await until(recordings, list => list[0]?.stopped, 'scripted source stopped on exit');
    await page.clock.runFor(1600);
    assert.equal((await recordings()).length, 1, 'no background playback');
    await scrollTo(page, scene.play);
    await delay(120);
    await page.clock.runFor(1000);
    assert.equal((await runningState()).playing, false);
    assert.equal((await recordings()).length, 1, 'no automatic sound after return');
    await click(page, scene.play);
    const resumed = await until(recordings, list => list.length === 2, 'scripted source continued');
    assert.ok(resumed[1].offset > .8, 'resume begins near the frozen cursor, not at zero');
    await click(page, '#demo-sound');
    assert.equal((await recordings())[1].stopped, true);
  });
}

test('hero keeps its one-time initial autoplay when first seen after page load', {
  skip: !browserTests, timeout: 20_000,
}, async t => {
  const page = await fixture(t);
  const hero = scenes[0];
  await scrollTo(page, '#team-play');
  await delay(120);
  assert.equal(await visiblePixels(page, hero.section), 0);
  await page.clock.runFor(1200);
  assert.equal((await state(page, hero)).playing, false);
  await scrollTo(page, hero.play);
  await until(() => state(page, hero), value => value.playing, 'original autoplay on first appearance');
});
