'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createRecorderHost } = require('../src/main/recorder-host');
const { createListener, createSender } = require('../src/main/remote-link');
const { setTimeout: delay } = require('node:timers/promises');

async function until(check) {
  for (let i = 0; i < 250; i++) { if (check()) return; await delay(10); }
  assert.fail('Timed out waiting for recorder state');
}

test('rotating the credential revokes a live authenticated connection and reattaches the same meeting', async t => {
  const original = { host: '127.0.0.1', port: 0, token: 'original-test-credential' };
  const replacement = { ...original, token: 'replacement-test-credential' };
  const states = [], replies = [], errors = [];
  let port, requests = 0;
  const host = createRecorderHost({
    createListener(opts) {
      // Preserve the initially assigned ephemeral port across every rebind.
      const ws = createListener({ ...opts, port: port || 0 });
      return { ...ws, async listen() { port = (await ws.listen()).port; } };
    },
    onReady() {}, onRequest: () => requests++, onProblem: s => errors.push(s)
  });
  t.after(() => host.close());
  await host.configure(original);
  const meeting = host.createListener({ ...original, onAudio() {}, onState: s => states.push(s) });
  await meeting.listen();
  const connect = token => {
    const client = createSender({ url: 'ws://127.0.0.1:' + port, token, reconnectMs: 5000,
      onState: (state, detail) => replies.push({ token, state, detail }) });
    t.after(() => client.stop()); client.start(); return client;
  };
  const old = connect(original.token);
  await until(() => states.includes('connected'));
  await host.configure(replacement);
  await until(() => replies.some(s => s.state === 'disconnected'));
  assert.ok(states.includes('disconnected'));
  assert.equal(old.requestAnswer(), false);
  connect(original.token);
  await until(() => replies.some(s => s.detail?.includes('rejected authentication')));
  const current = connect(replacement.token);
  await until(() => states.filter(s => s === 'connected').length === 2);
  await until(() => current.requestAnswer()); await until(() => requests === 1);
  assert.deepEqual(errors, []);
  await meeting.close();
  assert.equal(meeting.command('start'), false);
});

test('callbacks and writes are gated immediately on rotation, and a closed meeting cannot reattach its lease', async t => {
  const sockets = [], states = [];
  let frames = 0, requests = 0;
  const host = createRecorderHost({ createListener(opts) {
    const socket = { opts, listen: async () => {}, close: async () => {}, stats: () => ({ connected: true }), sendAnswer: () => true, command: () => true };
    sockets.push(socket); return socket;
  }, onReady() {}, onRequest: () => requests++, onProblem() {} });
  t.after(() => host.close());
  const original = { host: '127.0.0.1', port: 47615, token: 'fixture-original' };
  await host.configure(original);
  const meeting = host.createListener({ ...original, onState: s => states.push(s), onAudio: () => frames++ });
  await meeting.listen();
  assert.deepEqual(states, ['connected']);
  // The next meeting has remote disabled. Explicit rotation must still revoke this meeting's credential.
  await host.configure(null);
  const rotated = host.configure(null, 'fixture-replacement');
  const stale = sockets[0].opts;
  stale.onAudio(); stale.onAnswerRequest();
  assert.equal(host.sendAnswer({}), false); assert.equal(meeting.command('start'), false);
  await rotated;
  const fresh = sockets[1].opts;
  assert.equal(fresh.token, 'fixture-replacement');
  stale.onAudio(); stale.onAnswerRequest(); stale.onState('connected');
  fresh.onAudio(); fresh.onAnswerRequest(); fresh.onState('connected');
  assert.deepEqual(states, ['connected', 'disconnected', 'connected']);
  assert.equal(frames, 1); assert.equal(requests, 1);
  const ending = meeting.close();
  fresh.onAudio(); fresh.onAnswerRequest(); assert.equal(host.sendAnswer({}), false);
  await ending;
  await assert.rejects(meeting.listen(), /busy/);
  assert.equal(sockets.length, 2);
  assert.equal(frames, 1); assert.equal(requests, 1);
});
