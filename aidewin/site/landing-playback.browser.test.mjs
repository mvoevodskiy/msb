import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import test from 'node:test';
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

async function fixture(t, viewport = { width: 1440, height: 900 }) {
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
  const browser = await chromium.launch({ ...(channel ? { channel } : {}), headless: true, args: ['--mute-audio'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport });
  await context.route('**/*', route => {
    if (route.request().url() === base + '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html });
    return route.request().url().startsWith(base + '/') ? route.continue() : route.abort();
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
  return page.locator(selector).evaluate(element => element.scrollIntoView({ block: 'center', behavior: 'instant' }));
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
    await page.clock.runFor(10_000);
    assert.deepEqual(await state(page, scene), result);
    await scrollTo(page, scene.replay);
    await click(page, scene.replay);
    const started = await state(page, scene);
    assert.equal(started.playing, true);
    assert.equal(started.view ?? started.phase, scene.initial);
  });
}
