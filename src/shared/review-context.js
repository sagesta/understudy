'use strict';

// Saved Markdown retains the text of a gap but not the live turn's gap flag.
function isTranscriptGap(words) {
  return /^\[(?:Room microphone|Recorder microphone|Recorder computer audio) was unavailable for about \d+ seconds?\.\]$/.test(words)
    || /^\[Recorder disconnected for about \d+ seconds?\. Audio from the other PC is missing\.\]$/.test(words)
    || /^\[About \d+(?:\.\d+)? seconds? of audio from the other PC was lost\.\]$/.test(words)
    || /^\[Transcription fell behind here, so about \d+ seconds? of speech was skipped\.\]$/.test(words);
}

function roomAroundSuggestion(turns, anchor) {
  const result = { before: [], after: [], gap: null };
  if (!Array.isArray(anchor) || !anchor.every(({ turnId, chars }) => turns[turnId - 1]?.length >= chars)) return result;
  // A turn may gain words after an interjection. Its timestamp still belongs
  // to the original words, so the saved offsets separate the two excerpts.
  for (const { turnId, chars } of anchor) {
    const words = turns[turnId - 1];
    if (isTranscriptGap(words)) { result.before.length = result.after.length = 0; continue; }
    const before = words.slice(0, chars).trim(), after = words.slice(chars).trim();
    if (before) result.before.push(before);
    if (after) result.after.push({ turnId, text: after });
  }
  for (let i = anchor.at(-1)?.turnId || 0; i < turns.length && result.after.length < 3; i++) {
    const turn = { turnId: i + 1, text: turns[i].trim() };
    if (isTranscriptGap(turn.text)) { result.gap = turn; break; }
    if (turn.text) result.after.push(turn);
  }
  return result;
}

if (typeof module !== 'undefined') module.exports = { isTranscriptGap, roomAroundSuggestion };
