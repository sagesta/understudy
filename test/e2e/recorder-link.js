'use strict';
// Run both Electron entry points against a loopback link. All settings and audio are fixtures.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { _electron: electron } = require('playwright');
const { mockDeepgram, mockLlm } = require('../mocks');
const { wavToPcm16, pcm16ToWav } = require('../../src/main/stt/wav');

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function checkRecorderThumbnail(recorderApp, id) {
  await recorderApp.evaluate(async ({ BrowserWindow, desktopCapturer }, id) => {
    const win = BrowserWindow.fromId(id);
    if (win.isContentProtected()) throw new Error('Windows preview is disabled for the Recorder controls.');
    const hwnd = win.getMediaSourceId().split(':')[1];
    // Tint a real control in this fixture so even a dark theme can be distinguished from a black preview.
    const css = await win.webContents.insertCSS('#quit { background: rgb(238, 35, 161) !important; }');
    let timer, latest = 'not listed';
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Windows did not capture the Recorder Quit button: ' + latest)), 8000);
    });
    const end = Date.now() + 8000;
    try {
      do {
        const sources = await Promise.race([timeout, desktopCapturer.getSources({
          types: ['window'], thumbnailSize: { width: 300, height: 200 }, fetchWindowIcons: false
        })]);
        // Only inspect this fixture window. Another Recorder can have the same title.
        const source = sources.find(s => s.name === 'Understudy Recorder' && s.id.split(':')[1] === hwnd);
        if (source && !source.thumbnail.isEmpty()) {
          const pixels = source.thumbnail.toBitmap(); // Windows BGRA
          let matched = 0;
          for (let i = 0; i < pixels.length; i += 4) {
            if (Math.abs(pixels[i] - 161) < 35 && pixels[i + 1] < 70 && pixels[i + 2] > 200) matched++;
          }
          if (matched >= 16) return;
          latest = 'window found, tinted button pixels=' + matched;
        } else latest = source ? 'window found, empty thumbnail' : 'fixture window not listed';
        await Promise.race([timeout, new Promise(resolve => setTimeout(resolve, 200))]);
      } while (Date.now() < end);
      throw new Error('Windows did not capture the Recorder Quit button: ' + latest);
    } finally {
      clearTimeout(timer);
      await win.webContents.removeInsertedCSS(css);
    }
  }, id);
}

async function checkRecorderPlacement(recorderApp, mini, recorderEntry, recorderData) {
  const handle = await recorderApp.browserWindow(mini);
  const id = await handle.evaluate(win => win.id);
  const placement = () => recorderApp.evaluate(({ BrowserWindow, screen }, id) => {
    const win = BrowserWindow.fromId(id);
    const bounds = win.getBounds();
    const title = { x: bounds.x + Math.floor(bounds.width / 2), y: bounds.y + 12 };
    const contains = area => title.x >= area.x && title.y >= area.y &&
      title.x < area.x + area.width && title.y < area.y + area.height;
    return { visible: win.isVisible() && !win.isMinimized(), bounds,
      onScreen: screen.getAllDisplays().some(d => contains(d.workArea)),
      onPointerScreen: contains(screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea) };
  }, id);
  async function waitForTitle(onPointerScreen) {
    const until = Date.now() + 8000;
    let state;
    do {
      state = await placement();
      if (state.visible && (onPointerScreen ? state.onPointerScreen : state.onScreen)) return;
      await new Promise(resolve => setTimeout(resolve, 80));
    } while (Date.now() < until);
    assert.fail('Recorder title bar is inaccessible: ' + JSON.stringify(state));
  }
  try {
    await waitForTitle(false);
    await recorderApp.evaluate(({ BrowserWindow, screen }, id) => {
      const right = Math.max(...screen.getAllDisplays().map(d => d.bounds.x + d.bounds.width));
      BrowserWindow.fromId(id).setPosition(right + 600, 150);
    }, id);
    assert.equal((await placement()).onScreen, false, 'Fixture moved the window off every display');
    // Launch the same profile through the normal Windows single-instance path.
    await promisify(execFile)(require('electron'), [recorderEntry, '--no-sandbox', '--recorder'], {
      env: { ...process.env, UNDERSTUDY_DATA_DIR: recorderData }, windowsHide: true, timeout: 20000
    });
    await waitForTitle(true);
    assert.equal(await mini.locator('#quit').isVisible(), true);
    await checkRecorderThumbnail(recorderApp, id);
  } finally { await handle.dispose(); }
}

async function main() {
  const root = path.resolve(__dirname, '../..'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'understudy-pair-e2e-'));
  // Passing the standalone app.asar checks the files delivered to the recorder PC in the same isolated profile.
  const recorderEntry = process.argv[2] ? path.resolve(process.argv[2]) : root;
  const mainData = path.join(dir, 'main'), recorderData = path.join(dir, 'recorder');
  for (const d of [mainData, recorderData]) fs.mkdirSync(d);
  const wave = path.join(dir, 'recorder-room.wav');
  const { pcm, sampleRate } = wavToPcm16(fs.readFileSync(path.join(root, 'test/fixtures/question.wav')));
  const padded = new Int16Array(pcm.length + 45 * sampleRate);
  padded.set(pcm);
  fs.writeFileSync(wave, pcm16ToWav(padded, sampleRate));
  let generated = 0, mainApp, recorderApp;
  const llm = await mockLlm(body => {
    if (JSON.stringify(body.messages).includes('single word: ready')) return 'ready';
    return 'Suggested answer number ' + (++generated) + '.';
  });
  const speech = await mockDeepgram(['How should we roll it out?'], { acknowledgeSilence: true });
  try {
    const port = await freePort(), token = 'only-a-test-recorder-credential';
    fs.writeFileSync(path.join(mainData, 'settings.json'), JSON.stringify({
      remote: { enabled: true, host: '127.0.0.1', port, listen: 'room' },
      copilot: { autoMode: 'manual' }, llm: { baseUrls: { anthropic: llm.url }, webSearch: false },
      meetingsDir: path.join(dir, 'Meetings'), notesDir: path.join(dir, 'Notes')
    }));
    fs.writeFileSync(path.join(mainData, 'secrets.json'), JSON.stringify({
      remoteToken: { plain: token }, anthropic: { plain: 'mock' }, deepgram: { plain: 'mock' }
    }));
    // Simulate setup recovery to suppress peer discovery until the test connects over loopback.
    fs.writeFileSync(path.join(recorderData, 'recorder.json'), '{}');
    const launch = (dataDir, extra, entry = root) => electron.launch({ executablePath: require('electron'),
      args: [entry, '--no-sandbox', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
        '--use-file-for-fake-audio-capture=' + wave, ...extra], env: { ...process.env,
        UNDERSTUDY_DATA_DIR: dataDir, UNDERSTUDY_FAKE_AUDIO: wave, UNDERSTUDY_STT_URL: speech.url } });
    mainApp = await launch(mainData, []);
    await mainApp.firstWindow();
    let mainPage;
    for (let i = 0; i < 100 && !mainPage; i++) {
      mainPage = mainApp.windows().find(w => w.url().endsWith('/app.html'));
      if (!mainPage) await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(mainPage, 'Main Understudy window opened');
    await mainPage.waitForFunction(() => Boolean(window.api));
    const invoke = async (channel, ...args) => {
      const reply = await mainPage.evaluate(([name, params]) => window.api.invoke(name, ...params), [channel, args]);
      assert.equal(reply.ok, true, reply.error); return reply.value;
    };
    recorderApp = await launch(recorderData, ['--recorder'], recorderEntry);
    let mini = await recorderApp.firstWindow();
    await mini.waitForURL('**/recorder-setup.html');
    await mini.waitForFunction(() => Boolean(window.recorder));
    if (process.platform === 'win32') await checkRecorderPlacement(recorderApp, mini, recorderEntry, recorderData);
    await mini.evaluate(value => window.recorder.connect(JSON.stringify(value)), { url: 'ws://127.0.0.1:' + port, token });
    const waitForState = async (matches, description) => {
      const end = Date.now() + 30000;
      let state;
      do {
        state = await mini.evaluate(() => window.recorder.getState());
        if (matches(state)) return state;
        await new Promise(resolve => setTimeout(resolve, 80));
      } while (Date.now() < end);
      throw new Error(description + ': ' + JSON.stringify(state));
    };
    await waitForState(s => s.state === 'waiting', 'Waiting for the paired recorder');
    if (process.platform === 'win32') {
      // Only the setup renderer crashes. The fixture is paired and idle, with no capture window.
      const replacement = recorderApp.waitForEvent('window', { timeout: 15000 });
      await recorderApp.evaluate(({ BrowserWindow }) => {
        const setup = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('/recorder-setup.html'));
        setup.webContents.forcefullyCrashRenderer();
      });
      mini = await replacement;
      await mini.waitForURL('**/recorder-setup.html');
      await mini.waitForFunction(() => Boolean(window.recorder));
      await waitForState(s => s.state === 'waiting' && !s.recording, 'Waiting for the recovered control window');
    }
    await invoke('meeting:start', { title: 'Loopback fixture' });
    try { await mini.waitForFunction(() => !document.querySelector('#request').disabled, null, { polling: 100, timeout: 10000 }); }
    catch (err) {
      const recorder = await mini.evaluate(() => window.recorder.getState());
      const session = await invoke('meeting:state');
      throw new Error('Recorder button stayed disabled: ' + JSON.stringify({ recorder, active: session.active, capture: session.capture }), { cause: err });
    }
    await mini.click('#request');
    const first = (await waitForState(s => s.answer.phase === 'ready' && s.answer.text, 'Waiting for recorder answer')).answer.text;
    const cards = async () => (await invoke('meeting:state')).cards.filter(c => c.action === 'say');
    assert.equal((await cards()).length, 1);
    assert.equal((await cards())[0].text, first);
    await invoke('meeting:action', 'say', {});
    // A near-simultaneous cross-device click may legitimately reuse the first answer.
    if ((await cards()).length === 1) await invoke('meeting:action', 'say', {});
    const second = await waitForState(s => s.answer.phase === 'ready' && s.answer.text !== first, 'Waiting for main PC answer');
    assert.equal((await cards()).at(-1).text, second.answer.text);
    await invoke('meeting:pause');
    await waitForState(s => !s.recording && !s.answer.canRequest && !s.answer.text, 'Waiting for pause');
    await invoke('meeting:stop');
    await mini.click('#quit');
    await recorderApp.close(); recorderApp = null;
    console.log('Both Electron apps showed the same answer from each button; pausing cleared the recorder and Quit exited.');
  } finally {
    await recorderApp?.close().catch(() => {});
    await mainApp?.close().catch(() => {});
    await speech.close(); await llm.close();
  }
}
main().catch(err => { console.error(err); process.exitCode = 1; });
