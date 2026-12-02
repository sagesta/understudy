'use strict';
const { assessAnswers } = require('./review-answers');

// Results live beside each suggestion. Only in-flight work and retry timers belong to this app instance.
// A meeting file that has not arrived a day after the last suggestion is not coming (deleted, or never saved):
// the review then goes ahead without a transcript, which Claude marks as unclear, instead of waiting for ever.
const WAIT_FOR_TRANSCRIPT_MS = 24 * 60 * 60 * 1000;

function createAnswerReviewJobs({ store, llm, hasKey, getModel, isLive, notify, assess = assessAnswers,
  retryDelays = [60000, 300000, 1800000], waitLimitMs = WAIT_FOR_TRANSCRIPT_MS, now = Date.now }) {
  const queue = new Set(), failures = new Map(), awaitingTranscript = new Set();
  let active = null, closed = false;

  function clearFailure(id) {
    clearTimeout(failures.get(id)?.timer);
    failures.delete(id);
  }

  const waitedOut = all => now() - Math.max(...all.map(entry => entry.at)) >= waitLimitMs;

  function status(id) {
    if (active?.id === id) return { state: 'working' };
    const all = store.getAnswerReview(id);
    if (!all.some(entry => !entry.assessment)) return { state: 'ready' };
    if (isLive(id)) return { state: 'pending', message: 'Claude will review the suggestions when the meeting ends.' };
    if (!hasKey()) return { state: 'needs-key', message: 'Add your Anthropic key in Settings > API keys. The review will start automatically.' };
    const failure = failures.get(id);
    if (failure) return { state: 'error', message: failure.message };
    if (awaitingTranscript.has(id) && !waitedOut(all)) return { state: 'pending', message: 'Waiting for the saved meeting transcript to arrive.' };
    enqueue(id);
    return { state: 'pending', message: 'Queued for Claude to review.' };
  }

  function failed(id, error) {
    const transient = ['network', 'timeout', 'rate_limit', 'server', 'empty', 'format'].includes(error?.kind);
    const attempts = (failures.get(id)?.attempts || 0) + 1;
    const failure = { attempts, message: 'Claude could not finish this review. Saved suggestions are available to retry.' };
    if (error?.kind === 'auth') failure.message = 'Anthropic rejected the key. Update it in Settings > API keys to resume reviews.';
    if (error?.kind === 'not_found') failure.message = 'Anthropic could not use the selected Claude model. Check the model in Settings > Answers.';
    if (transient && attempts <= retryDelays.length) {
      failure.message = 'Claude could not finish this review. Understudy will retry automatically.';
      failure.timer = setTimeout(() => enqueue(id), retryDelays[attempts - 1]);
      failure.timer.unref?.();
    }
    failures.set(id, failure);
  }

  async function drain() {
    if (closed || active || !queue.size) return;
    const id = queue.values().next().value;
    queue.delete(id);
    const controller = new AbortController();
    active = { id, controller };
    try {
      if (isLive(id) || !hasKey()) return;
      const all = store.getAnswerReview(id), entries = all.filter(entry => !entry.assessment);
      if (!entries.length) return;
      const saved = store.find(id);
      // A sidecar may have synced while another PC is still recording. Only the recording PC
      // can confirm that a meeting really ended without a transcript, or a long silence.
      if (!saved && !store.answerReviewWithoutTranscript(id) && !waitedOut(all)) { awaitingTranscript.add(id); return; }
      awaitingTranscript.delete(id);
      const transcript = saved?.transcript || '';
      notify(id);
      await assess({ llm, model: getModel(), entries, transcript, signal: controller.signal,
        onAssessment(answerId, assessment) {
          if (closed || controller.signal.aborted) return;
          store.saveAnswerAssessment(id, answerId, assessment);
        } });
      clearFailure(id);
    } catch (e) {
      if (!closed) failed(id, e);
    } finally {
      active = null;
      if (!closed) { notify(id); if (queue.size) setImmediate(drain); }
    }
  }

  function enqueue(id) {
    if (closed || queue.has(id) || active?.id === id || isLive(id)) return;
    queue.add(id);
    setImmediate(drain);
  }

  return {
    enqueue, status,
    retry(id) { clearFailure(id); awaitingTranscript.delete(id); enqueue(id); return status(id); },
    resume() {
      if (closed || !hasKey()) return;
      // Run after startup/recovery so opening Understudy never waits for a model or a folder scan.
      setImmediate(() => {
        if (closed) return;
        try { for (const id of store.listPendingAnswerReviews()) if (!failures.has(id)) enqueue(id); }
        catch { /* A disconnected Meetings folder can be retried after it is available again. */ }
      });
    },
    close() {
      closed = true;
      active?.controller.abort();
      queue.clear();
      for (const id of failures.keys()) clearFailure(id);
    },
  };
}

module.exports = { createAnswerReviewJobs };
