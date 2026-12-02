'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { MeetingStore, newMeta } = require('../src/main/meetings/store');
const { copyTree } = require('../src/main/shared-folder');
const assessment = { verdict: 'on-point', reason: 'The suggestion addresses the ownership question.', improvement: '', model: 'claude-test' };

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'understudy-answer-review-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new MeetingStore(dir, path.join(dir, '.live'));
  const meta = newMeta('', new Date(2026, 10, 15, 9, 10, 11));
  const entry = { id: 17, at: meta.startMs + 1000, question: 'Who owns the release?', text: 'I can check.\n\n**Friday** works.',
    anchor: [{ turnId: 2, chars: 30 }] };
  return { dir, meta, store, entry };
}

test('suggestions survive restart without a transcript and copy with the configured Meetings folder', async (t) => {
  const { dir, meta, store, entry } = fixture(t);
  store.saveAnswerReview(meta, { ...entry, speaker: 'Invented', target: 'you' });
  assert.deepEqual(store.list(), []);
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'understudy-review-copy-'));
  t.after(() => fs.rmSync(copy, { recursive: true, force: true }));
  await copyTree(dir, copy);
  const fresh = new MeetingStore(copy, path.join(copy, '.live'));
  assert.deepEqual(fresh.getAnswerReview(meta.id), [{ ...entry, partial: false, assessment: null }]);
  assert.deepEqual(fresh.listAnswerReviews(), [{ meetingId: meta.id, title: meta.title, date: meta.date, start: meta.start,
    startMs: meta.startMs, count: 1, onPoint: 0, missed: 0, unclear: 0, pending: 1 }]);
  assert.deepEqual(fresh.listPendingAnswerReviews(), [meta.id]);
});

test('a repeated capture or reviewer retry preserves the first Claude assessment and current meeting title', (t) => {
  const { dir, meta, store, entry } = fixture(t);
  const other = new MeetingStore(dir, path.join(dir, '.live'));
  store.saveAnswerReview(meta, entry);
  assert.deepEqual(other.saveAnswerAssessment(meta.id, entry.id, assessment).assessment, assessment);
  const file = path.join(dir, 'Answer Reviews', 'meeting-' + meta.id + '.jsonl');
  const original = fs.readFileSync(file, 'utf8');
  store.saveAnswerReview(meta, entry);
  assert.deepEqual(store.saveAnswerAssessment(meta.id, entry.id, { ...assessment, verdict: 'missed' }).assessment, assessment);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  const earlier = { ...entry, id: 18, at: entry.at - 1, partial: true };
  store.saveAnswerReview(meta, earlier);
  assert.deepEqual(store.getAnswerReview(meta.id).map((x) => [x.id, x.assessment?.verdict, x.partial]), [[18, undefined, true], [17, 'on-point', false]]);
  const transcript = '**[09:14:01] Speaker 1:** Something the room said.';
  store.save(meta, 'Notes', transcript);
  store.renameMeeting(meta.id, 'Release review');
  const [summary] = store.listAnswerReviews();
  assert.equal(summary.title, 'Release review');
  assert.equal(summary.count, 2); assert.equal(summary.onPoint, 1); assert.equal(summary.pending, 1);
  other.saveAnswerAssessment(meta.id, earlier.id, { ...assessment, verdict: 'unclear' });
  assert.equal(store.listAnswerReviews()[0].unclear, 1);
  assert.equal(store.listAnswerReviews()[0].pending, 0);
  assert.deepEqual(store.listPendingAnswerReviews(), []);
  assert.equal(store.find(meta.id).transcript, transcript);
  assert.throws(() => store.saveAnswerAssessment(meta.id, 909, assessment), /suggestion/);
  assert.throws(() => store.saveAnswerReview({ ...meta, startMs: meta.startMs + 1 }, earlier), /Another meeting/);
});

test('manual ratings and incomplete Claude output do not count as assessments or prevent retry', (t) => {
  const { dir, meta, store, entry } = fixture(t);
  store.saveAnswerReview(meta, entry);
  const file = path.join(dir, 'Answer Reviews', 'meeting-' + meta.id + '.jsonl');
  fs.appendFileSync(file, JSON.stringify({ meetingId: meta.id, answerId: entry.id, rating: 'missed' }) + '\n{"assessment":');
  for (const patch of [{ verdict: 'helpful' }, { reason: ' ' }, { improvement: {} }, { model: '' }]) {
    assert.throws(() => store.saveAnswerAssessment(meta.id, entry.id, { ...assessment, ...patch }));
  }
  assert.equal(store.getAnswerReview(meta.id)[0].assessment, null);
  assert.equal(store.listAnswerReviews()[0].missed, 0);
  assert.deepEqual(store.listPendingAnswerReviews(), [meta.id]);
  store.saveAnswerAssessment(meta.id, entry.id, { ...assessment, verdict: 'missed', improvement: 'Name a clear next step.' });
  const reopened = new MeetingStore(dir, path.join(dir, '.live'));
  assert.equal(reopened.listAnswerReviews()[0].missed, 1);
  assert.deepEqual(reopened.listPendingAnswerReviews(), []);
  assert.equal(reopened.getAnswerReview(meta.id)[0].assessment.improvement, 'Name a clear next step.');
});

test('the durable no-transcript marker applies only to an existing review and the recording that ended', (t) => {
  const { dir, meta, store, entry } = fixture(t);
  store.markAnswerReviewNoTranscript(meta.id);
  assert.equal(fs.existsSync(path.join(dir, 'Answer Reviews')), false);
  assert.equal(store.answerReviewWithoutTranscript(meta.id), false);
  store.saveAnswerReview(meta, entry);
  store.markAnswerReviewNoTranscript(meta.id, meta.startMs + 1);
  assert.equal(store.answerReviewWithoutTranscript(meta.id), false);
  store.markAnswerReviewNoTranscript(meta.id);
  const file = path.join(dir, 'Answer Reviews', 'meeting-' + meta.id + '.jsonl');
  const final = fs.readFileSync(file, 'utf8');
  store.markAnswerReviewNoTranscript(meta.id);
  assert.equal(fs.readFileSync(file, 'utf8'), final);
  const reopened = new MeetingStore(dir, path.join(dir, '.live'));
  assert.equal(reopened.answerReviewWithoutTranscript(meta.id), true);
  assert.equal(reopened.find(meta.id), null);
  assert.equal(reopened.getAnswerReview(meta.id)[0].assessment, null);
});

test('crash recovery marks only the local zero-turn meeting, and keeps its autosave if the review cannot be marked', t => {
  const { dir, meta, store, entry } = fixture(t);
  store.beginLive(meta);
  store.saveAnswerReview(meta, entry);
  const other = newMeta('Another PC', new Date(meta.startMs + 60000));
  store.saveAnswerReview(other, entry); // The other computer's transcript has not reached this PC.
  const live = path.join(dir, '.live'), autosave = path.join(live, meta.id + '.jsonl');
  const fresh = new MeetingStore(dir, live);
  fresh.recoverOrphans(meta.id);
  assert.ok(fs.existsSync(autosave));
  assert.equal(fresh.answerReviewWithoutTranscript(meta.id), false);
  const denied = t.mock.method(fresh, 'markAnswerReviewNoTranscript', () => { throw new Error('Write failed'); });
  assert.deepEqual(fresh.recoverOrphans(null), []);
  assert.ok(fs.existsSync(autosave));
  denied.mock.restore();
  assert.deepEqual(fresh.recoverOrphans(null), []);
  assert.equal(fs.existsSync(autosave), false);
  assert.equal(fresh.answerReviewWithoutTranscript(meta.id), true);
  assert.equal(fresh.answerReviewWithoutTranscript(other.id), false);
  assert.equal(fresh.find(meta.id), null);
});

test('an autosave too damaged to recover is set aside and its answer review stops waiting for a transcript', t => {
  const { dir, meta, store, entry } = fixture(t);
  store.saveAnswerReview(meta, entry);
  const live = path.join(dir, '.live');
  fs.mkdirSync(live, { recursive: true });
  fs.writeFileSync(path.join(live, meta.id + '.jsonl'), '{"type":"me\n'); // no meta line and no turns
  fs.writeFileSync(path.join(live, 'bad name!.jsonl'), 'junk\n');
  assert.deepEqual(store.recoverOrphans(null), []);
  assert.ok(fs.existsSync(path.join(live, 'corrupt', meta.id + '.jsonl')));
  assert.ok(fs.existsSync(path.join(live, 'corrupt', 'bad name!.jsonl')), 'a name that cannot have a review is still set aside');
  assert.equal(store.answerReviewWithoutTranscript(meta.id), true);
});

test('invalid ids, malformed data and symlinked review folders cannot create review files', (t) => {
  const { dir, meta, store, entry } = fixture(t);
  for (const id of ['../outside', '', null, '.']) assert.throws(() => store.saveAnswerReview({ ...meta, id }, entry));
  for (const patch of [{ id: -1 }, { at: Infinity }, { text: ' ' }, { anchor: [{turnId:0,chars:0}] }]) {
    assert.throws(() => store.saveAnswerReview(meta, { ...entry, ...patch }));
  }
  assert.throws(() => store.getAnswerReview('../outside'));
  assert.deepEqual(store.getAnswerReview(meta.id), []);
  assert.deepEqual(store.listAnswerReviews(), []);
  const target = path.join(dir, 'other');
  fs.mkdirSync(target);
  try { fs.symlinkSync(target, path.join(dir, 'Answer Reviews'), process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (err) { if (err.code === 'EPERM' || err.code === 'EACCES') return; throw err; }
  assert.throws(() => store.saveAnswerReview(meta, entry));
  assert.deepEqual(fs.readdirSync(target), []);
});
