'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createRecorderHost } = require('../src/main/recorder-host');
const { mirrorRecorderAnswers } = require('../src/main/recorder-answers');
const { createListener, createSender } = require('../src/main/remote-link');
const { setTimeout: delay } = require('node:timers/promises');

async function until(check) {
  for (let i = 0; i < 250; i++) { if (check()) return; await delay(10); }
  assert.fail('Recorder state did not arrive');
}

test('idle pairing, a meeting and reconnection share authenticated answers without sharing stale audio', async t => {
  const config = { host: '127.0.0.1', port: 0, token: 'local-test-credential-only' };
  let port, available = false, mirror, audio = 0, asks = 0;
  const answers = [], meeting = Object.assign(new EventEmitter(), { active: false, cards: new Map() });
  const host = createRecorderHost({
    createListener(options) {
      const link = createListener(options);
      return { ...link, async listen() { const addr = await link.listen(); port = addr.port; return addr; } };
    }, onReady: () => mirror.publish(), onRequest: () => mirror.request(), onProblem: () => {}
  });
  t.after(() => host.close());
  mirror = mirrorRecorderAnswers({ meeting, available: () => available, send: v => host.sendAnswer(v),
    ask() {
      const card = { id: ++asks, action: 'say', status: 'streaming', visible: true, quote: 'What next?', text: '' };
      meeting.cards.set(card.id, card); meeting.emit('card', card);
    }
  });
  await host.configure(config);
  const sender = createSender({ ...config, url: 'ws://127.0.0.1:' + port, reconnectMs: 20, onAnswer: a => answers.push(a) });
  t.after(() => sender.stop());
  sender.start(); await until(() => answers.length);
  assert.equal(answers.at(-1).canRequest, false);
  const lease = host.createListener({ ...config, onAudio: () => audio++ });
  await lease.listen();
  available = meeting.active = true; lease.command('start');
  await until(() => answers.at(-1).canRequest);
  sender.requestAnswer(); await until(() => answers.at(-1).state === 'loading');
  assert.equal(mirror.join('say'), 1, 'simultaneous click on the main PC reuses the recorder request');
  mirror.request(); assert.equal(asks, 1);
  const card = meeting.cards.get(1);
  card.text = 'Start with a pilot.'; meeting.emit('card-delta', { id: 1, delta: card.text });
  await until(() => answers.at(-1).text === card.text);
  assert.equal(answers.at(-1).state, 'streaming');
  card.status = 'done'; meeting.emit('card-done', card);
  await until(() => answers.at(-1).state === 'ready');
  assert.equal(answers.at(-1).question, 'What next?');
  sender.push('them', new Int16Array(1600)); await until(() => audio === 1);
  available = false; lease.command('stop');
  await until(() => answers.at(-1).canRequest === false && !answers.at(-1).text);
  await lease.close();
  assert.equal(audio, 1);
});
