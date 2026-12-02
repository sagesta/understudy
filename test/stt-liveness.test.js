'use strict';
// A speech connection that dies without closing, speech lost while the service cannot be reached, and the idle stop
// waiting while an input is down (reviews of connectivity, December 2026).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { WebSocketServer } = require('ws');

const { DeepgramStream } = require('../src/main/stt/deepgram');
const { Settings } = require('../src/main/settings');
const { createLlm } = require('../src/main/llm');
const { Library } = require('../src/main/knowledge/library');
const { MeetingStore } = require('../src/main/meetings/store');
const { MeetingSession } = require('../src/main/session');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const audio = (seconds) => new Int16Array(Math.round(seconds * 16000)).fill(1000);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'understudy-live-'));

// The first connection goes dead under the client: the server stops reading, so no reply and no pong ever comes.
async function deadThenHealthy() {
  const server = http.createServer();
  const wss = new WebSocketServer({ server });
  let connections = 0;
  wss.on('connection', (ws) => { if (++connections === 1) ws._socket.pause(); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `ws://127.0.0.1:${server.address().port}/v1/listen`, connections: () => connections,
    close: () => new Promise((r) => { for (const c of wss.clients) c.terminate(); wss.close(); server.close(r); }) };
}

test('a speech connection that stops answering is ended and reconnected, and the audio sent into it is marked as lost', async () => {
  const dg = await deadThenHealthy();
  const stream = new DeepgramStream({ apiKey: 'k', baseUrl: dg.url, liveness: { pingMs: 50, deadMs: 300 } });
  const states = [], finals = [];
  stream.on('state', (s) => states.push(s));
  stream.on('final', (f) => finals.push(f));
  stream.on('error', () => {});
  stream.start();
  for (let i = 0; i < 50 && !states.includes('listening'); i++) await sleep(20);
  for (let i = 0; i < 30; i++) stream.send(audio(0.1)); // 3 seconds into a socket that will never answer
  for (let i = 0; i < 150 && dg.connections() < 2; i++) await sleep(20);
  await sleep(200);
  assert.equal(dg.connections(), 2, 'it reconnected on its own');
  assert.ok(states.includes('reconnecting'));
  assert.equal(finals.length, 1);
  assert.equal(finals[0].gap, true);
  assert.match(finals[0].text, /could not be reached, so about 3 seconds of audio was not transcribed/);
  await stream.stop();
  await dg.close();
});

test('ending a meeting while the speech service is unreachable marks what was held for it', async () => {
  const server = http.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  await new Promise((r) => server.close(r)); // nothing listens there now
  const stream = new DeepgramStream({ apiKey: 'k', baseUrl: `ws://127.0.0.1:${port}/v1/listen` });
  const finals = [];
  stream.on('final', (f) => finals.push(f));
  stream.on('error', () => {});
  stream.start();
  for (let i = 0; i < 200; i++) stream.send(audio(0.1)); // 20 seconds: 15 are held, 5 are dropped on the way
  await stream.stop();
  assert.equal(finals.length, 1);
  assert.equal(finals[0].gap, true);
  assert.match(finals[0].text, /about 20 seconds of audio was not transcribed/);
});

test('the idle stop does not count time while speech or the recorder cannot be heard', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const settings = new Settings(path.join(dir, 'cfg'), { available: () => false });
  settings.set({ me: { name: 'Ade' }, stt: { provider: 'groq' }, copilot: { autoStopMinutes: 1 } });
  settings.setSecret('anthropic', 'ak'); settings.setSecret('groq', 'gk');
  const session = new MeetingSession({ settings, library: new Library(), store: new MeetingStore(path.join(dir, 'M'), path.join(dir, 'live')),
    llm: createLlm(settings, {}), getProfile: () => '', getPersonality: () => '' });
  const idle = [];
  session.on('idle', () => idle.push(Date.now()));
  session.start({ channels: ['them'] });
  session.setInputDown('recorder', true);
  t.mock.timers.tick(5 * 60000);
  assert.equal(idle.length, 0, 'five minutes with the recorder away is not silence');
  session.setInputDown('recorder', false);
  t.mock.timers.tick(45000);
  assert.equal(idle.length, 0, 'silence is counted from when the recorder came back');
  t.mock.timers.tick(30000);
  assert.equal(idle.length, 1);
  clearInterval(session.idleTimer);
  // The same for the speech stream itself: while it reconnects, nobody can be heard.
  session.active = false; session.start({ channels: ['them'] });
  session.streams.them.emit('state', 'reconnecting');
  t.mock.timers.tick(5 * 60000);
  assert.equal(idle.length, 1);
  session.streams.them.emit('state', 'listening');
  t.mock.timers.tick(75000);
  assert.equal(idle.length, 2);
  session.active = false; clearInterval(session.idleTimer);
});
