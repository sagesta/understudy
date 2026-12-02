'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { createAnswerReviewJobs } = require('../src/main/meetings/answer-review-jobs');

const result = { verdict: 'on-point', reason: 'It answers the question.', improvement: '', model: 'claude-test' };
const immediate = () => new Promise((resolve) => setImmediate(resolve));
async function settle() {
  // Discovery, the queued meeting, and the next queued meeting each run on their own turn.
  for (let i = 0; i < 5; i++) await immediate();
}
function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}
const pending = id => ({ id, assessment: null });
const finish = ({ entries, onAssessment }) => entries.forEach(({ id }) => onAssessment(id, result));

function fixture(t, records, assess = finish, options = {}) {
  const env = { records, folder: 'original', hasKey: true, live: '', scans: 0,
    missingTranscript: new Set(), endedWithoutTranscript: new Set() };
  const calls = [], writes = [], notifications = [];
  const llm = {};
  const store = {
    listPendingAnswerReviews() {
      env.scans++;
      return Object.keys(env.records).filter(id => env.records[id].some(entry => !entry.assessment));
    },
    getAnswerReview(id) { return (env.records[id] || []).map((entry) => ({ ...entry })); },
    find(id) { return env.missingTranscript.has(id) ? null : { transcript: 'Room transcript for ' + id }; },
    answerReviewWithoutTranscript(id) { return env.endedWithoutTranscript.has(id); },
    saveAnswerAssessment(id, answerId, value) {
      const entry = env.records[id].find(item => item.id === answerId);
      assert.ok(entry);
      writes.push({ folder: env.folder, id, answerId });
      entry.assessment = value;
    },
  };
  const jobs = createAnswerReviewJobs({
    store, llm, hasKey: () => env.hasKey, getModel: () => 'claude-test', isLive: id => env.live === id,
    notify: id => notifications.push(id), retryDelays: [100],
    assess(request) { calls.push(request); return assess(request); }, ...options,
  });
  t.after(() => jobs.close());
  return { env, jobs, calls, writes, llm, notifications };
}

test('ending a meeting automatically reviews its suggestions once and ignores duplicate requests', async (t) => {
  const hold = deferred();
  const { env, jobs, calls, writes, llm, notifications } = fixture(t, { room: [pending(1), pending(2)] }, async request => {
    await hold.promise;
    finish(request);
  });
  env.live = 'room';
  jobs.enqueue('room');
  await settle();
  assert.equal(calls.length, 0);
  assert.equal(jobs.status('room').state, 'pending');
  env.live = '';
  jobs.enqueue('room');
  jobs.enqueue('room');
  await settle();
  assert.equal(jobs.status('room').state, 'working');
  jobs.enqueue('room');
  jobs.retry('room');
  jobs.resume();
  await settle();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].llm, llm);
  assert.equal(calls[0].model, 'claude-test');
  assert.equal(calls[0].transcript, 'Room transcript for room');
  hold.resolve();
  await settle();
  assert.deepEqual(writes.map(item => item.answerId), [1, 2]);
  assert.equal(jobs.status('room').state, 'ready');
  assert.ok(notifications.includes('room'));
  jobs.enqueue('room');
  await settle();
  assert.equal(calls.length, 1);
});

test('startup discovers unreviewed answers across meetings and leaves already reviewed answers alone', async (t) => {
  const records = {
    first: [{ id: 1, assessment: result }, pending(2)],
    complete: [{ id: 1, assessment: result }],
    second: [pending(3)],
  };
  const run = fixture(t, records);
  run.jobs.resume();
  assert.equal(run.env.scans, 0, 'folder discovery is deferred past startup');
  await settle();
  assert.deepEqual(run.writes.map(({ id, answerId }) => [id, answerId]), [['first', 2], ['second', 3]]);
  run.jobs.close();
  const restart = fixture(t, records);
  restart.jobs.resume();
  await settle();
  assert.equal(restart.env.scans, 1);
  assert.equal(restart.calls.length, 0);
});

test('missing Anthropic credentials leave work pending until the key becomes available', async (t) => {
  const { env, jobs, calls } = fixture(t, { room: [pending(1)] });
  env.hasKey = false;
  jobs.resume();
  jobs.enqueue('room');
  await settle();
  assert.equal(calls.length, 0);
  assert.equal(env.scans, 0);
  assert.equal(jobs.status('room').state, 'needs-key');
  env.hasKey = true;
  jobs.resume();
  await settle();
  assert.equal(calls.length, 1);
  assert.equal(jobs.status('room').state, 'ready');
});

test('after a network failure the timer retries only answers that still need an assessment', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let first = true;
  const { jobs, calls, writes } = fixture(t, { room: [pending(1), pending(2)] }, request => {
    if (first) {
      first = false;
      request.onAssessment(1, result);
      throw Object.assign(new Error('Temporary network failure'), { kind: 'network' });
    }
    finish(request);
  });
  jobs.enqueue('room');
  await settle();
  assert.equal(jobs.status('room').state, 'error');
  assert.match(jobs.status('room').message, /retry automatically/i);
  t.mock.timers.tick(99);
  await settle();
  assert.equal(calls.length, 1);
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(calls.map(({ entries }) => entries.map(({ id }) => id)), [[1, 2], [2]]);
  assert.deepEqual(writes.map(item => item.answerId), [1, 2]);
  assert.equal(jobs.status('room').state, 'ready');
});

test('closing the worker on a folder change discards late results and queued meetings', async (t) => {
  const hold = deferred();
  const { env, jobs, calls, writes } = fixture(t, { room: [pending(1)], queued: [pending(2)] }, async request => {
    await hold.promise; // Simulate a model callback that still arrives after abort.
    finish(request);
  });
  jobs.enqueue('room');
  jobs.enqueue('queued');
  await settle();
  assert.equal(calls.length, 1);
  jobs.close();
  env.folder = 'new folder';
  env.records = { room: [pending(1)], queued: [pending(2)] };
  assert.equal(calls[0].signal.aborted, true);
  hold.resolve();
  await settle();
  assert.equal(calls.length, 1);
  assert.deepEqual(writes, []);
  assert.equal(env.records.room[0].assessment, null);
});

test('a remote review waits for its transcript while a meeting finalised without speech can be assessed', async (t) => {
  const { env, jobs, calls, writes } = fixture(t, { syncing: [pending(3)], empty: [pending(4)] });
  env.missingTranscript.add('syncing');
  env.missingTranscript.add('empty');
  env.endedWithoutTranscript.add('empty');
  jobs.resume();
  await settle();
  assert.deepEqual(writes.map(record => record.id), ['empty']);
  assert.equal(calls[0].transcript, '');
  env.missingTranscript.delete('syncing');
  jobs.resume();
  await settle();
  assert.deepEqual(writes.map(record => record.id), ['empty', 'syncing']);
  assert.equal(calls[1].transcript, 'Room transcript for syncing');
});

test('a meeting file that never arrives stops waiting a day after the last suggestion and is reviewed without it', async (t) => {
  let clock = 1_000_000;
  const { env, jobs, calls, writes } = fixture(t, { gone: [{ id: 5, at: clock, assessment: null }] }, finish,
    { now: () => clock, waitLimitMs: 1000 });
  env.missingTranscript.add('gone');
  jobs.resume();
  await settle();
  assert.equal(calls.length, 0);
  assert.match(jobs.status('gone').message, /Waiting for the saved meeting transcript/);
  clock += 999;
  assert.match(jobs.status('gone').message, /Waiting/);
  clock += 1;
  assert.equal(jobs.status('gone').state, 'pending'); // re-queued by the status check itself
  await settle();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].transcript, '');
  assert.deepEqual(writes.map(item => item.id), ['gone']);
  assert.equal(jobs.status('gone').state, 'ready');
});