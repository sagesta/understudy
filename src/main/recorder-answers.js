'use strict';

function mirrorRecorderAnswers({ meeting, available, send, ask, now = Date.now }) {
  const eligible = card => card.visible && ['say', 'answer'].includes(card.action) && card.status !== 'cancelled';
  const active = () => Boolean(available() && meeting.active && !meeting.paused && !meeting.stopping);
  let latest, lastClick = null, askingFromRecorder = false;
  const simultaneous = side => lastClick?.side === side && latest === lastClick.id && now() - lastClick.at <= 1500;
  function publish() {
    if (!active()) { send({ state: 'idle', text: '', canRequest: false }); return; }
    const card = latest && meeting.cards.get(latest);
    if (!card || !eligible(card)) { send({ state: 'idle', text: '', canRequest: true }); return; }
    const state = card.status === 'error' ? 'error' : card.status === 'done' ? 'ready' : card.text ? 'streaming' : 'loading';
    send({ state, text: (state === 'error' ? card.error || 'The answer could not be generated.' : card.text).slice(0, 12000),
      question: (card.quote || '').slice(0, 500), canRequest: state === 'ready' || state === 'error' });
  }
  meeting.on('card', card => {
    if (eligible(card)) {
      latest = card.id;
      if (card.action === 'say' && !card.auto) lastClick = { id: card.id, at: now(), side: askingFromRecorder ? 'recorder' : 'main' };
      publish();
    }
  });
  for (const event of ['card-delta', 'card-done', 'card-remove']) {
    meeting.on(event, card => { if (card.id === latest) publish(); });
  }
  meeting.on('state', () => { if (!meeting.active) { latest = null; lastClick = null; } publish(); });
  return {
    publish,
    request() {
      if (!active() || meeting.cards.get(latest)?.status === 'streaming' || simultaneous('main')) { publish(); return; }
      // The card event fires synchronously, even when a provider returns immediately.
      askingFromRecorder = true;
      try { Promise.resolve(ask()).catch(publish); } finally { askingFromRecorder = false; }
    },
    join(action) {
      if (action !== 'say' || askingFromRecorder || !active() || !simultaneous('recorder')) return null;
      lastClick = null;
      return latest;
    }
  };
}
module.exports = { mirrorRecorderAnswers };
