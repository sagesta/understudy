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

test('a busy chosen microphone is retried as itself, and a missing one is replaced by the default only until it is back', async () => {
  const statuses = [], asked = [], timers = new Map(), listeners = {};
  const window = { api: { captureStatus: (status) => statuses.push(status), sendAudio() {} } };
  const stream = () => {
    const track = { stop() {}, addEventListener() {} };
    return { getAudioTracks: () => [track], getTracks: () => [track], getVideoTracks: () => [] };
  };
  const failure = (name) => Object.assign(new Error(name), { name });
  let chosen = 'busy', listed = [];
  const devices = {
    addEventListener(name, fn) { listeners[name] = fn; },
    enumerateDevices: async () => listed,
    async getUserMedia({ audio }) {
      const id = audio.deviceId?.exact || 'default';
      asked.push(id);
      if (id === 'usb' && chosen === 'busy') throw failure('NotReadableError');
      if (id === 'usb' && chosen === 'gone') throw failure('NotFoundError');
      return stream();
    }
  };
  const connect = () => ({ connect() {}, disconnect() {} });
  const AudioContext = class {
    state = 'running'; audioWorklet = { addModule: async () => {} };
    createMediaStreamSource() { return connect(); } createGain() { return { ...connect(), gain: {} }; } async close() {}
  };
  const AudioWorkletNode = class { port = { postMessage() {} }; connect() {} disconnect() {} };
  let timerId = 0;
  const captureJs = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'capture.js'), 'utf8');
  vm.runInNewContext(captureJs, { window, navigator: { mediaDevices: devices }, AudioContext, AudioWorkletNode,
    setTimeout(fn, delay) { timers.set(++timerId, { fn, delay }); return timerId; },
    clearTimeout: (id) => timers.delete(id), setInterval() {}, clearInterval() {}
  });
  async function fire(delay) {
    const entry = [...timers].find(([, timer]) => timer.delay === delay);
    assert.ok(entry, 'timer set for ' + delay + 'ms');
    timers.delete(entry[0]); await entry[1].fn();
  }
  await window.startCapture({ mic: true, micDeviceId: 'usb' });
  assert.deepEqual(asked, ['usb']);
  assert.equal(statuses.at(-1).channels.me, 'error');
  await fire(15000);
  assert.deepEqual(asked, ['usb', 'usb'], 'the retry asks for the chosen microphone, not the default');
  chosen = 'gone';
  await fire(1500); // a failed retry backs off before the next attempt
  assert.deepEqual(asked.slice(2), ['usb', 'default']);
  assert.equal(statuses.at(-1).channels.me, 'on');
  assert.match(statuses.at(-1).message, /default microphone/);
  // Something else changes while the chosen microphone is still missing: stay on the default.
  listeners.devicechange(); await fire(1500);
  assert.equal([...timers.values()].some((t) => t.delay === 300), false);
  chosen = 'ok'; listed = [{ kind: 'audioinput', deviceId: 'usb' }];
  listeners.devicechange(); await fire(1500); await fire(300);
  assert.equal(asked.at(-1), 'usb');
  assert.equal(statuses.at(-1).channels.me, 'on');
  assert.equal(statuses.at(-1).message, undefined);
  await window.stopCapture();
});
