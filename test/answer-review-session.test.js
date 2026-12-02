'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { MeetingSession } = require('../src/main/session');
const { DEFAULTS } = require('../src/main/settings');
const { MeetingStore } = require('../src/main/meetings/store');

function fixture(t, store) {
  const settings = structuredClone(DEFAULTS);
  settings.copilot.autoMode = 'manual';
  settings.stt.suggestNames = false;
  const reviews = [], requests = [];
  const session = new MeetingSession({
    settings: { get: () => settings },
    library: { chunkCount: 0 },
    store: store || { beginLive() {}, appendLive() {}, endLive() {}, save() {},
      saveAnswerReview(meta, entry) { reviews.push({ meetingId: meta.id, ...entry }); } },
    llm: { streamChat(_role, { onText }) {
      const request = Promise.withResolvers();
      requests.push({ ...request, onText });
      return request.promise;
    } },
    getProfile: () => '', getPersonality: () => '',
  });
  session._openStreams = () => {}; // no devices, speech provider or files
  session.start({ title: 'Release review', room: true, channels: ['them'] });
  t.after(() => session.stop());
  const finish = async (text, result = {}) => {
    const req = requests.at(-1);
    const done = once(session, 'card-done');
    req.onText(text);
    req.resolve({ usage: { input: 0, cached: 0, output: 0 }, ...result });
    return (await done)[0];
  };
  return { session, reviews, requests, finish };
}

test('the exact visible suggestion and question keep the transcript boundary from the first words', async t => {
  const { session, reviews, requests, finish } = fixture(t);
  const question = 'Which service should roll out first?';
  session._onFinal('them', question, 'Speaker 1', '1.1');
  session._onFinal('them', 'Okay.', 'Speaker 2', '1.1');
  session._onFinal('them', 'Right.', 'Speaker 3', '1.1');
  const card = session.runAction('say');
  assert.equal(card.quote, question);
  requests[0].onText('Pilot **billing** first.\n');
  assert.equal(reviews.length, 0);
  session._onFinal('them', 'Let’s start with a pilot.', 'Speaker 1', '1.1');
  const complete = await finish('Then check the error rate.');
  assert.equal(reviews.length, 1);
  const review = reviews[0];
  assert.equal(review.meetingId, session.meta.id);
  assert.equal(review.id, card.id);
  assert.equal(review.question, question);
  assert.equal(review.text, complete.text);
  assert.ok(review.at >= card.startedAt && review.at <= Date.now());
  assert.deepEqual(review.anchor, [{ turnId: 1, chars: question.length }, { turnId: 2, chars: 5 }, { turnId: 3, chars: 6 }]);
  assert.equal(session.transcript.turns[0].text.slice(review.anchor[0].chars).trim(), 'Let’s start with a pilot.');
  session.cancelCard(card.id); // redisplaying a completed card never duplicates history
  await session.stop();
  assert.equal(reviews.length, 1);
});

test('a saved room meeting and its separate suggestion history reopen together', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'understudy-review-session-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const open = () => new MeetingStore(path.join(tmp, 'Meetings'), path.join(tmp, 'live'));
  const { session, finish } = fixture(t, open());
  session._onFinal('them', 'What should we review?', null, '1.1');
  session.runAction('say');
  await finish('The pilot results.');
  session._onFinal('them', 'Please bring the graphs.', null, '1.1');
  const { meta } = await session.stop();
  const reopened = open();
  const [saved] = reopened.getAnswerReview(meta.id);
  assert.equal(reopened.answerReviewWithoutTranscript(meta.id), false);
  assert.equal(saved.text, 'The pilot results.');
  assert.equal(saved.question, 'What should we review?');
  const transcript = reopened.find(meta.id).transcript;
  assert.match(transcript, /What should we review\? Please bring the graphs\./);
  assert.ok(!transcript.includes(saved.text));
});

test('a meeting ending with a thin-context suggestion and zero turns marks it ready after any write retry', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'understudy-empty-review-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const store = new MeetingStore(path.join(tmp, 'Meetings'), path.join(tmp, 'live'));
  const { session, finish } = fixture(t, store);
  const save = store.saveAnswerReview.bind(store);
  store.saveAnswerReview = () => { throw new Error('Folder temporarily unavailable'); };
  session.runAction('say');
  await finish('Could you clarify the topic?');
  assert.equal(store.answerReviewWithoutTranscript(session.meta.id), false);
  store.saveAnswerReview = save;
  const ended = await session.stop();
  assert.equal(ended.turns, 0);
  assert.equal(ended.file, null);
  assert.equal(store.answerReviewWithoutTranscript(ended.meta.id), true);
  assert.equal(store.getAnswerReview(ended.meta.id)[0].text, 'Could you clarify the topic?');
});

test('a failed zero-turn marker during clean stop leaves local evidence for recovery on restart', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'understudy-review-restart-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const open = () => new MeetingStore(path.join(tmp, 'Meetings'), path.join(tmp, 'live'));
  const store = open();
  const { session, finish } = fixture(t, store);
  session.runAction('say');
  await finish('Could you clarify the topic?');
  t.mock.method(store, 'markAnswerReviewNoTranscript', () => { throw new Error('Write failed'); });
  const ended = await session.stop();
  assert.match(ended.reviewSaveError, /marked as ready/);
  const restarted = open();
  assert.equal(restarted.answerReviewWithoutTranscript(ended.meta.id), false);
  restarted.recoverOrphans(null);
  assert.equal(restarted.answerReviewWithoutTranscript(ended.meta.id), true);
  assert.equal(restarted.getAnswerReview(ended.meta.id)[0].text, 'Could you clarify the topic?');
});

test('automatic and passed answers are included, and a suggestion with no heard question stays unquoted', async t => {
  const { session, reviews, finish } = fixture(t);
  session.runAction('say');
  await finish('Could you clarify the topic?');
  assert.equal(reviews[0].question, '');
  assert.deepEqual(reviews[0].anchor, []);
  const ask = 'Can we schedule the pilot?';
  session._setPassed({ turnId: 1, ask, speaker: 'Speaker 2', target: 'room' });
  session.answerPassed(session.passed.id);
  await finish('I can schedule it.');
  session.setAutoMode('questions');
  session._onFinal('them', 'Which version should we test?', 'Speaker 1', '1.1');
  session._fireAuto(session.transcript.turns[0].id);
  await finish('The candidate release.', { truncated: true });
  assert.deepEqual(reviews.map(entry => entry.question), ['', ask, 'Which version should we test?']);
  assert.equal(reviews.at(-1).partial, true);
});

test('cancelled, failed and empty suggestions and unrelated actions are omitted', async t => {
  const { session, reviews, requests, finish } = fixture(t);
  session.runAction('say');
  requests[0].onText('A discarded draft…');
  session.runAction('say');
  requests[0].resolve({ usage: { input: 0, cached: 0, output: 0 } });
  const failure = once(session, 'card-done');
  requests[1].onText('A failed draft…');
  requests[1].reject(new Error('Provider unavailable'));
  assert.equal((await failure)[0].status, 'error');
  session.runAction('say');
  await finish('  ');
  session.runAction('ask', { typed: 'A separate private question' });
  await finish('Private response.');
  session.runAction('say');
  const pending = requests.at(-1);
  pending.onText('Meeting is ending…');
  await session.stop();
  pending.resolve({ usage: { input: 0, cached: 0, output: 0 } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(reviews, []);
});

for (const restored of [true, false]) test('review writes can fail without losing the live answer; folder restored on stop: ' + restored, async t => {
  const { session, reviews, finish } = fixture(t);
  const save = session.store.saveAnswerReview;
  let attempts = 0;
  session.store.saveAnswerReview = (meta, entry) => {
    if (++attempts === 1 || !restored) throw new Error('Disk unavailable');
    save(meta, entry);
  };
  const warning = once(session, 'hint');
  session.runAction('say');
  assert.equal((await finish('The pilot can start today.')).status, 'done');
  assert.match((await warning)[0].message, /try again/);
  const stop = await session.stop();
  assert.equal(attempts, 2);
  if (restored) { assert.equal(reviews.length, 1); assert.equal(stop.reviewSaveError, undefined); }
  else assert.match(stop.reviewSaveError, /could not be saved/);
});
