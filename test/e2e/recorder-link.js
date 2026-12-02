'use strict';
// Run both Electron entry points against a loopback link. All settings and audio are fixtures.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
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
async function main() {
  const root = path.resolve(__dirname, '../..'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'understudy-pair-e2e-'));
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
    const launch = (dataDir, extra) => electron.launch({ executablePath: require('electron'),
      args: [root, '--no-sandbox', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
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
    recorderApp = await launch(recorderData, ['--recorder']);
    const mini = await recorderApp.firstWindow();
    await mini.waitForURL('**/recorder-setup.html');
    await mini.waitForFunction(() => Boolean(window.recorder));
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
