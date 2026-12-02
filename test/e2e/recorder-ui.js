'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright');

async function main() {
  const browser = await chromium.launch({ timeout: 20000 }).catch(() => chromium.launch({ channel: 'msedge', timeout: 20000 }));
  try {
    const page = await browser.newPage({ viewport: { width: 420, height: 380 }, colorScheme: 'dark' });
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.addInitScript(() => {
      let state = { state: 'waiting', label: 'Connected, waiting', target: 'ws://100.64.0.10:43127',
        autoStart: false, discovering: false, recording: false, message: '', answer: { phase: 'idle', text: '', canRequest: true } };
      let render;
      window.stats = { requests: 0, quits: 0, released: 0 };
      window.setRecorder = patch => { state = { ...state, ...patch }; render(state); };
      window.recorder = {
        getState: () => Promise.resolve(state),
        onState: fn => { render = fn; },
        requestAnswer: async () => { window.stats.requests++; window.setRecorder({ answer: { phase: 'loading', text: '', canRequest: false } }); return state; },
        quit: async () => { window.stats.quits++; }
      };
      const track = { addEventListener() {}, stop() { window.stats.released++; } };
      window.openMic = () => Promise.resolve({ getAudioTracks: () => [track], getTracks: () => [track] });
      Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { value: constraints => {
        window.stats.micConstraints = constraints;
        return window.openMic();
      } });
      window.AudioContext = class {
        createAnalyser() { return { getFloatTimeDomainData: data => data.fill(0.3) }; }
        createMediaStreamSource() { return { connect() {} }; }
        async resume() {}
        async close() {}
      };
    });
    await page.goto(pathToFileURL(path.join(__dirname, '..', '..', 'src', 'renderer', 'recorder-setup.html')).href);
    const request = page.getByRole('button', { name: 'What to say' });
    await request.click();
    assert.equal(await page.evaluate(() => window.stats.requests), 1);
    assert.equal(await request.isDisabled(), true);
    const answer = 'I’d start with a small pilot, watch the error rate, and keep the previous version ready. If the pilot stays healthy, I’d widen the rollout.';
    for (const [phase, text] of [['streaming', 'I’d start with a small pilot'], ['ready', answer]]) {
      await page.evaluate(([phase, text]) => window.setRecorder({ state: 'sendingRoom', label: 'Sending audio from the microphone',
        recording: true, answer: { phase, text, question: 'How would you roll this change out safely?', canRequest: phase === 'ready' } }), [phase, text]);
      assert.equal(await page.locator('#answer').textContent(), text);
    }
    if (process.argv[2]) await page.screenshot({ path: path.resolve(process.argv[2]) });
    await page.evaluate(() => window.setRecorder({ state: 'disconnected', label: 'Not connected', recording: false,
      answer: { phase: 'idle', text: '', canRequest: false }, message: 'ECONNREFUSED. Open Understudy on the main PC.' }));
    assert.equal(await page.locator('#answer-panel').isHidden(), true);
    assert.equal(await request.isDisabled(), true);
    assert.match(await page.locator('#message').textContent(), /ECONNREFUSED/);
    await page.locator('#tools > summary').click();
    await page.clock.install();
    await page.getByRole('button', { name: 'Test room microphone' }).click();
    await page.waitForFunction(() => !document.getElementById('level').hidden);
    await page.clock.runFor(200);
    assert.ok(await page.locator('#level').evaluate(el => el.value > 0));
    assert.deepEqual(await page.evaluate(() => window.stats.micConstraints), {
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 }, video: false
    });
    await page.clock.fastForward(8100);
    assert.match(await page.locator('#mic-result').textContent(), /Sound detected/);
    assert.equal(await page.evaluate(() => window.stats.released), 1);
    await page.evaluate(() => {
      const open = window.openMic;
      window.openMic = () => new Promise(resolve => { window.finishOpening = () => resolve(open()); });
    });
    await page.getByRole('button', { name: 'Test room microphone' }).click();
    await page.evaluate(() => window.setRecorder({ state: 'sendingRoom', recording: true }));
    await page.evaluate(() => window.finishOpening());
    assert.equal(await page.evaluate(() => window.stats.released), 2);
    await page.getByRole('button', { name: 'Quit recorder' }).click();
    assert.equal(await page.evaluate(() => window.stats.quits), 1);
    assert.deepEqual(errors, []);
    console.log('Recorder window, streamed answers, connection errors, microphone meter and cleanup passed.');
  } finally { await browser.close(); }
}
main().catch(err => { console.error(err); process.exitCode = 1; });
