'use strict';
// Notes after a meeting: a passing provider failure is retried, the reason stays on show, and quitting from the tray
// writes the notes of the meeting it ends (reviews of connectivity and older code, December 2026). The glue in
// main.js cannot be loaded outside Electron, so its own text is run here against stand-ins.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');
const between = (a, b) => { const i = mainSrc.indexOf(a), j = mainSrc.indexOf(b, i + 1); assert.ok(i >= 0 && j > i, `${a} .. ${b} found in main.js`); return mainSrc.slice(i, j); };
const NOTES = between('// Notes are written after the transcript is already safely on disk.', '// ---------------------------------------------------------------- notes bridge');
const QUIT = between('// Quitting during a meeting saves it first', '// ---------------------------------------------------------------- shortcuts');
const flush = () => new Promise((r) => setImmediate(r));
const fail = (kind) => Object.assign(new Error(kind === 'auth' ? 'Anthropic rejected the API key.' : 'The network dropped.'), { kind });

function harness({ generate, meetingActive = false, ended = null }) {
  const events = [], log = { quit: 0, hidden: 0, tip: '', stopped: 0, generate: 0 };
  const win = { isDestroyed: () => false, hide: () => { log.hidden++; } };
  const deps = {
    notesJobs: new Map(), broadcast: (e) => events.push(e), openForRewrite: () => ({ notes: '' }), store: {},
    generateNotes: async (o) => { log.generate++; return generate(o, log.generate); },
    llm: {}, settings: { get: () => ({ me: { name: 'Ade' }, library: { includeMeetings: false } }) },
    rewriteSaved: () => 'meeting.md', reindexLibrary: () => {},
    serial: (fn) => fn(), connectionTest: null, stopCapture: () => {}, bridge: null,
    meeting: { active: meetingActive, stop: async () => { log.stopped++; return ended; } }, liveEnded: () => {},
    overlayWin: win, appWin: win, tray: { isDestroyed: () => false, setToolTip: (t) => { log.tip = t; } }, app: { quit: () => { log.quit++; } },
  };
  const names = Object.keys(deps);
  const make = new Function(...names, `let quitting = false;\n${NOTES}\n${QUIT}\nreturn { writeNotes, waitForNotes, quitApp, notesFailed, quittingNow: () => quitting };`);
  return { api: make(...names.map((n) => deps[n])), events, log, deps };
}
const meta = { id: 'm1', title: 'Weekly sync' };

test('notes that fail on a passing network problem are tried again, and the reason says so', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { api, events, log } = harness({ generate: (_o, n) => { if (n === 1) throw fail('network'); return { notesMd: 'Notes', title: '' }; } });
  await api.writeNotes(meta, 'md', 'plain');
  const error = events.find((e) => e.status === 'error');
  assert.match(error.message, /notes could not be written: The network dropped\. Understudy will try again in 1 minute\./);
  assert.match(api.notesFailed.get('m1').message, /try again in 1 minute/, 'kept for the meetings list');
  t.mock.timers.tick(59999); await flush();
  assert.equal(log.generate, 1);
  t.mock.timers.tick(1); await flush(); await flush();
  assert.equal(log.generate, 2);
  assert.equal(events.at(-1).status, 'done');
  assert.equal(api.notesFailed.has('m1'), false, 'the reason goes once notes are written');
});

test('a rejected key is not retried on its own, and a manual retry replaces a pending one', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const auth = harness({ generate: () => { throw fail('auth'); } });
  await auth.api.writeNotes(meta, 'md', 'plain');
  assert.doesNotMatch(auth.events.at(-1).message, /try again/);
  t.mock.timers.tick(3600000); await flush();
  assert.equal(auth.log.generate, 1);

  const net = harness({ generate: (_o, n) => { if (n === 1) throw fail('network'); return { notesMd: 'Notes', title: '' }; } });
  await net.api.writeNotes(meta, 'md', 'plain');
  await net.api.writeNotes(meta, 'md', 'plain', { rewrite: true }); // the person pressed "Write notes"
  assert.equal(net.log.generate, 2);
  t.mock.timers.tick(3600000); await flush();
  assert.equal(net.log.generate, 2, 'the timer set by the first failure does not run again');
});

test('quitting from the tray during a meeting saves it and writes its notes before the app closes', async () => {
  let release;
  const { api, log } = harness({ meetingActive: true, ended: { file: 'f.md', meta, transcriptMd: 'md', transcriptPlain: 'plain' },
    generate: () => new Promise((r) => { release = () => r({ notesMd: 'Notes', title: '' }); }) });
  const quitting = api.quitApp();
  for (let i = 0; i < 20 && !release; i++) await flush();
  assert.equal(log.stopped, 1);
  assert.equal(log.generate, 1, 'the notes are being written');
  assert.equal(log.quit, 0, 'the app waits for them');
  assert.match(log.tip, /writing the notes, then closing/);
  assert.equal(log.hidden, 2);
  release();
  await quitting;
  assert.equal(log.quit, 1);
});

test('a notes job that never finishes cannot keep the app open', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { api, deps } = harness({ generate: () => new Promise(() => {}) });
  const ac = new AbortController();
  deps.notesJobs.set('stuck', ac);
  const waiting = api.waitForNotes(1000);
  for (let i = 0; i < 5; i++) { t.mock.timers.tick(250); await flush(); }
  await waiting;
  assert.equal(ac.signal.aborted, true);
});
