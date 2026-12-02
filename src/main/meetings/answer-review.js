'use strict';
const fs = require('node:fs');
const path = require('node:path');

const ID = /^[A-Za-z0-9_-]{1,48}$/;
const MAX_BYTES = 32 * 1024 * 1024;
const positiveId = (n) => Number.isSafeInteger(n) && n > 0;
const timestamp = (n) => Number.isSafeInteger(n) && n >= 0 && n <= 8640000000000000;
const invalid = () => new Error('That answer review could not be read.');

function meetingInfo(meta) {
  if (!meta || typeof meta.id !== 'string' || !ID.test(meta.id)
      || typeof meta.title !== 'string' || !meta.title.trim() || meta.title.length > 200
      || typeof meta.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(meta.date)
      || typeof meta.start !== 'string' || !/^\d{2}:\d{2}$/.test(meta.start) || !timestamp(meta.startMs)) throw invalid();
  const { id, title, date, start, startMs } = meta;
  return { id, title, date, start, startMs };
}

function answerInfo(entry) {
  if (!entry || !positiveId(entry.id) || !timestamp(entry.at)
      || typeof entry.question !== 'string' || entry.question.length > 128000
      || typeof entry.text !== 'string' || !entry.text.trim() || entry.text.length > 256000
      || (entry.partial !== undefined && typeof entry.partial !== 'boolean')
      || !Array.isArray(entry.anchor) || entry.anchor.length > 3) throw invalid();
  const anchor = entry.anchor.map((turn, i) => {
    if (!turn || typeof turn !== 'object') throw invalid();
    const { turnId, chars } = turn;
    if (!positiveId(turnId) || !Number.isSafeInteger(chars) || chars < 0 || (i && turnId <= entry.anchor[i - 1].turnId)) throw invalid();
    return { turnId, chars };
  });
  return { id: entry.id, at: entry.at, question: entry.question, text: entry.text, partial: entry.partial === true, anchor };
}

function assessmentInfo(value) {
  if (!value || !['on-point', 'missed', 'unclear'].includes(value.verdict)
      || typeof value.reason !== 'string' || !value.reason.trim() || value.reason.length > 4000
      || typeof value.improvement !== 'string' || value.improvement.length > 4000
      || typeof value.model !== 'string' || !value.model.trim() || value.model.length > 200) throw invalid();
  return { verdict: value.verdict, reason: value.reason.trim(), improvement: value.improvement.trim(), model: value.model.trim() };
}

function directory(root, create) {
  const dir = path.join(root, 'Answer Reviews');
  if (create) fs.mkdirSync(dir, { recursive: true });
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw invalid();
  return dir;
}

function reviewFile(root, id, create = false) {
  if (typeof id !== 'string' || !ID.test(id)) throw invalid();
  const dir = directory(root, create);
  return dir ? path.join(dir, `meeting-${id}.jsonl`) : null;
}

function fileStat(file) {
  const stat = file && fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink > 1 || stat.size > MAX_BYTES)) throw invalid();
  return stat;
}

// One append per operation. Assessments and answers never rewrite each other's records.
// The leading newline also separates the next write from an interrupted final line.
function append(file, event) {
  const line = '\n' + JSON.stringify(event) + '\n';
  const prior = fileStat(file);
  if ((prior?.size || 0) + Buffer.byteLength(line) > MAX_BYTES) throw new Error('This meeting’s answer review is full.');
  fs.appendFileSync(file, line, { mode: 0o600 });
}

function read(file, id) {
  const answers = new Map();
  let meta = null, noTranscript = false;
  if (fileStat(file)) {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const event = JSON.parse(line);
        if (event.answer) {
          const info = meetingInfo(event.meeting);
          if (info.id !== id || (meta && info.startMs !== meta.startMs)) continue;
          const answer = answerInfo(event.answer);
          meta ||= info;
          if (!answers.has(answer.id)) answers.set(answer.id, { ...answer, assessment: null });
        } else if (event.noTranscript === true && event.meetingId === id && meta && event.startMs === meta.startMs) {
          noTranscript = true;
        } else if (event.meetingId === id && event.assessment && answers.has(event.answerId)) {
          // Two runners can finish the same pending suggestion. Keep its first complete assessment.
          const answer = answers.get(event.answerId);
          if (!answer.assessment) answer.assessment = assessmentInfo(event.assessment);
        }
      } catch { /* A partial or unreadable line cannot discard earlier or later answers. */ }
    }
  }
  return { meta, answers, noTranscript };
}

function save(root, meta, entry) {
  const meeting = meetingInfo(meta), answer = answerInfo(entry);
  const file = reviewFile(root, meeting.id, true);
  const existing = read(file, meeting.id);
  if (existing.meta && existing.meta.startMs !== meeting.startMs)
    throw new Error('Another meeting already has this answer review ID. Your existing review was kept.');
  if (!existing.answers.has(answer.id)) append(file, { meeting, answer });
}

function get(root, id) {
  const { answers } = read(reviewFile(root, id), id);
  return [...answers.values()].sort((a, b) => a.at - b.at || a.id - b.id);
}

function markNoTranscript(root, id, startMs) {
  const file = reviewFile(root, id);
  const { meta, noTranscript } = read(file, id);
  if (!meta || noTranscript || (startMs !== undefined && meta.startMs !== startMs)) return;
  append(file, { meetingId: id, startMs: meta.startMs, noTranscript: true });
}

function withoutTranscript(root, id) { return read(reviewFile(root, id), id).noTranscript; }

function assess(root, id, answerId, value) {
  if (!positiveId(answerId)) throw invalid();
  const assessment = assessmentInfo(value);
  const file = reviewFile(root, id);
  const answer = read(file, id).answers.get(answerId);
  if (!answer) throw new Error('That suggestion could not be found.');
  if (answer.assessment) return answer;
  append(file, { meetingId: id, answerId, assessment });
  return { ...answer, assessment };
}

function list(root, cache) {
  const dir = directory(root);
  if (!dir) return [];
  const summaries = [];
  for (const file of fs.readdirSync(dir, { withFileTypes: true })) {
    const match = file.isFile() && /^meeting-([A-Za-z0-9_-]{1,48})\.jsonl$/.exec(file.name);
    if (!match) continue;
    const location = path.join(dir, file.name);
    try {
      const st = fileStat(location);
      if (!st) continue;
      let hit = cache.get(location);
      if (!hit || st.size !== hit.size || st.mtimeMs !== hit.mtimeMs) {
        const { meta, answers } = read(location, match[1]);
        if (!meta) continue;
        const { id: meetingId, title, date, start, startMs } = meta;
        const summary = { meetingId, title, date, start, startMs, count: answers.size, onPoint: 0, missed: 0, unclear: 0, pending: 0 };
        for (const { assessment } of answers.values()) {
          const verdict = assessment?.verdict;
          summary[verdict === 'on-point' ? 'onPoint' : verdict || 'pending']++;
        }
        hit = { size: st.size, mtimeMs: st.mtimeMs, summary };
        cache.set(location, hit);
        if (cache.size > 2000) cache.delete(cache.keys().next().value);
      }
      summaries.push({ ...hit.summary });
    } catch { /* Another PC may be syncing this file. Continue showing the other meetings. */ }
  }
  return summaries.sort((a, b) => b.startMs - a.startMs || a.meetingId.localeCompare(b.meetingId));
}

module.exports = { save, get, assess, list, markNoTranscript, withoutTranscript };
