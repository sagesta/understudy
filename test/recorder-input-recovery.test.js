'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('losing a microphone retries its device while loopback continues in the capture window', async () => {
  const statuses = [], sent = [], nodes = [], timers = new Map();
  const window = { api: {
    captureStatus: (status) => statuses.push(status),
    sendAudio: (channel) => sent.push(channel)
  } };
  function device() {
    const track = { stopped: false, stop() { this.stopped = true; }, addEventListener(name, fn) { this[name] = fn; } };
    return { track, getAudioTracks: () => [track], getTracks: () => [track], getVideoTracks: () => [] };
  }
  let microphone = device(), micError = null;
  const computer = device(), connect = () => ({ connect() {}, disconnect() {} });
  const devices = {
    addEventListener() {}, enumerateDevices: async () => [],
    async getUserMedia() { if (micError) throw micError; return microphone; },
    getDisplayMedia: async () => computer
  };
  const AudioContext = class {
    state = 'running';
    audioWorklet = { addModule: async () => {} };
    createMediaStreamSource() { return connect(); }
    createGain() { return { ...connect(), gain: {} }; }
    async close() {}
  };
  const AudioWorkletNode = class {
    port = { postMessage() {} };
    constructor() { nodes.push(this); }
    connect() {}
    disconnect() {}
  };
  let timerId = 0;
  const captureJs = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'capture.js'), 'utf8');
  vm.runInNewContext(captureJs, { window, navigator: { mediaDevices: devices }, AudioContext, AudioWorkletNode,
    setTimeout(fn, delay) { timers.set(++timerId, { fn, delay }); return timerId; },
    clearTimeout: (id) => timers.delete(id), setInterval() {}, clearInterval() {}
  });
  async function retry(delay) {
    const entry = [...timers].find(([, timer]) => timer.delay === delay);
    assert.ok(entry, 'retry scheduled after ' + delay + 'ms');
    timers.delete(entry[0]); await entry[1].fn();
  }
  assert.equal(await window.startCapture({ mic: true, system: true }), true);
  micError = new Error('USB input disappeared');
  microphone.track.ended();
  assert.equal(statuses.at(-1).channels.me, 'lost');
  for (const delay of [1200, 1500, 3000, 4500, 6000]) await retry(delay);
  assert.equal(statuses.at(-1).channels.me, 'error');
  assert.match(statuses.at(-1).message, /USB input disappeared/);
  const pcm = { data: { peak: 0.5, pcm: new ArrayBuffer(3200) } };
  for (const node of nodes) node.port.onmessage?.(pcm);
  assert.deepEqual(sent, ['them']); assert.equal(computer.track.stopped, false);
  micError = null; microphone = device();
  await retry(15000); assert.equal(statuses.at(-1).channels.me, 'on');
  nodes.at(-1).port.onmessage(pcm); assert.deepEqual(sent, ['them', 'me']);
  await window.stopCapture();
  assert.equal(microphone.track.stopped, true); assert.equal(computer.track.stopped, true);
});
