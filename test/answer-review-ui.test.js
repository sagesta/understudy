'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const app = fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8');
const { roomAroundSuggestion, isTranscriptGap } = require('../src/shared/review-context');
const after = (turns, anchor) => roomAroundSuggestion(turns, anchor).after;

test('meeting sync reads an open review after a sidecar-only change and leaves unchanged or superseded views alone', async () => {
  const file = { meta: { id: 'm' }, transcript: 'room', notes: 'notes' };
  const list = [{ id: 'm', notesWorking: false }];
  const previous = [[{ assessment: null }], { state: 'pending' }];
  const updated = [[{ assessment: { verdict: 'onPoint' } }], { state: 'ready' }];
  const draws = [];
  const ctx = { list, selectedMeeting: 'm', shown: file, shownReview: JSON.stringify(previous), shownWorking: false,
    historyView: null, my: 1, renderSeq: 1, detailSeq: 1, meetingTab: 'review', notesState: new Map(),
    editing: () => false, drawDetail: (...args) => draws.push(args), readReview: () => updated,
    call: method => method === 'meetings:list' ? list : file };
  const fn = app.slice(app.indexOf('  const sameMeeting ='), app.indexOf('  let syncing ='));
  const sync = vm.runInNewContext(fn + '\nsyncOnce', ctx);
  await sync();
  assert.deepEqual(draws.pop(), [true, file, null, updated]);
  ctx.shownReview = JSON.stringify(updated);
  await sync(); assert.equal(draws.length, 0);
  ctx.shownReview = JSON.stringify(previous);
  ctx.readReview = async () => { ctx.detailSeq++; return updated; };
  await sync(); assert.equal(draws.length, 0);
  ctx.readReview = () => { throw new Error('Other tabs should not load review data'); };
  ctx.meetingTab = 'transcript'; await sync(); assert.equal(draws.length, 0);
});

test('an owner-name transcript label is editable only for an identified room recording', () => {
  const h = (tag, props, ...children) => ({ tag, ...props, children, append(node) { this.children.push(node); } });
  const fn = app.slice(app.indexOf('function canRename('), app.indexOf('// A search hit is a paragraph'));
  const transcript = vm.runInNewContext(fn + '\ntranscriptView', { h, isTranscriptGap, S: () => ({ me: { name: 'Ade' } }), speakerSlot: () => 1 });
  let clicked;
  for (const [room, element] of [[true, 'button'], [false, 'span'], [undefined, 'span']]) {
    const block = transcript('**[10:30] ADE:** We can start now.', label => { clicked = label; }, room);
    const label = block.children[0].children[1].children[0];
    assert.equal(label.tag, element);
    if (room) { label.onclick({}); assert.equal(clicked, 'ADE'); }
  }
  for (const source of ['Room microphone', 'Recorder microphone', 'Recorder computer audio']) {
    const block = transcript('**[10:30] ADE:** [' + source + ' was unavailable for about 2 seconds.]', () => {}, true);
    const row = block.children[0];
    assert.equal(row.dataset.turnId, 1);
    assert.equal(row.children[1].children[0].text, 'Transcript gap. ');
    assert.equal(row.children[1].children[1], source + ' was unavailable for about 2 seconds.');
  }
});

test('review excerpt includes words merged into earlier turns after pauses and excludes the earlier words', () => {
  const turns = ['Which system? The existing one.', 'Yes.', 'Right. Go ahead.', 'Anything else?', 'Later words.'];
  const anchor = [{ turnId: 1, chars: 'Which system?'.length }, { turnId: 2, chars: 'Yes.'.length }, { turnId: 3, chars: 'Right.'.length }];
  assert.deepEqual(after(turns, anchor), [
    { turnId: 1, text: 'The existing one.' }, { turnId: 3, text: 'Go ahead.' }, { turnId: 4, text: 'Anything else?' }
  ]);
});

test('review handles a suggestion before any speech, at the end, or with no matching transcript', () => {
  assert.deepEqual(after(['Later'], []), [{ turnId: 1, text: 'Later' }]);
  assert.deepEqual(after(['Last words.'], [{ turnId: 1, chars: 11 }]), []);
  assert.deepEqual(after(['Edited'], [{ turnId: 5, chars: 10 }]), []);
  assert.deepEqual(after(['Earlier'], undefined), []);
});

test('answer review shows Claude’s verdict, evidence and improvement alongside pending or failed work', async () => {
  const h = (tag, props, ...children) => ({ tag, ...props, children: children.flat(Infinity).filter(Boolean), append(node) { this.children.push(node); } });
  const ctx = { h, icon: () => null, renderMarkdown: (s) => s, roomAroundSuggestion, toSettings: () => () => {},
    btn: (label, _icon, onclick) => h('button', { text: label, onclick }) };
  const fn = app.slice(app.indexOf('function answerReviewContent('), app.indexOf('pages.meetings ='));
  const render = vm.runInNewContext(fn + '\nanswerReviewContent', ctx);
  const nodes = (root) => typeof root === 'object' ? [root, ...root.children.flatMap(nodes)] : [root];
  const entry = { id: 1, at: 1000, text: 'Suggestion', anchor: [], question: 'Original question' };
  const completed = { ...entry, assessment: { verdict: 'missed', reason: 'The question asked how soon.', improvement: 'Give the deadline.', model: 'claude-test' } };
  for (const source of ['Room microphone', 'Recorder microphone', 'Recorder computer audio']) {
    const gap = source + ' was unavailable for about 1 second.';
    const near = '[' + gap + '] This is a quote.';
    const transcript = [near, '[' + gap + ']', 'New topic beyond the gap.'].map(s => '**[10:30] Them:** ' + s).join('\n\n');
    const rendered = nodes(render([completed], { state: 'ready' }, transcript, null, () => {}))
      .map(n => typeof n === 'object' ? n.text : n);
    assert.ok(rendered.includes(near));
    assert.ok(rendered.includes('Transcript gap. '));
    assert.ok(rendered.includes(gap));
    assert.ok(!rendered.includes('New topic beyond the gap.'));
  }
  let retries = 0;
  const ui = nodes(render([completed, entry], { state: 'needs-key', message: 'Missing Anthropic key.' }, '', null, async () => { retries++; }));
  const words = ui.map((x) => typeof x === 'object' ? x.text : x).filter(Boolean);
  for (const label of ['Missed the point', 'The question asked how soon.', 'Give the deadline.', 'Awaiting assessment', 'Missing Anthropic key.']) assert.ok(words.includes(label));
  const actions = ui.filter((x) => x.tag === 'button');
  assert.deepEqual(actions.map((x) => x.text), ['Open API keys', 'Retry review']);
  await actions[1].onclick({ currentTarget: actions[1] });
  assert.equal(retries, 1);
  for (const state of ['pending', 'working']) {
    const pending = nodes(render([entry], { state }, '', null, () => {}));
    assert.ok(pending.some((x) => x.role === 'status' && x.text.includes('Claude')));
    assert.equal(pending.some((x) => x.tag === 'button'), false);
  }
  const error = nodes(render([entry], { state: 'error', message: 'Claude could not connect.' }, '', null, () => {}));
  assert.ok(error.some((x) => x.role === 'status' && x.text === 'Claude could not connect.'));
  assert.ok(error.some((x) => x.tag === 'button' && x.text === 'Retry review'));
});
