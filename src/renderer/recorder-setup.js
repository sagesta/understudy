'use strict';
const $ = (id) => document.getElementById(id);
const api = window.recorder;
let busy = false, revision = 0, state, micTest;
function render(next) {
  if (!state && next.state === 'unset') $('tools').open = true;
  state = next;
  $('status').dataset.state = state.state;
  $('label').textContent = state.discovering && state.state === 'unset' ? 'Finding main PC' : state.label;
  $('message').textContent = state.message;
  $('message').classList.toggle('progress', state.discovering);
  const target = state.target ? 'Main PC · ' + state.target.replace(/^ws:\/\//, '') : '';
  $('detail').textContent = state.state === 'waiting' && !state.recording && !state.answer.canRequest ?
    target + ' · Start a meeting there to request an answer.' : target;
  $('autostart').checked = state.autoStart;
  const { phase, text, question, canRequest } = state.answer;
  const receiving = phase === 'loading' || phase === 'streaming';
  $('answer-panel').hidden = !canRequest && phase === 'idle';
  $('answer-title').textContent = phase === 'error' ? 'Answer unavailable' : receiving ? 'Receiving answer from main PC' : 'Suggested answer';
  $('question').hidden = !question;
  $('question').textContent = question || '';
  $('answer').textContent = text || (receiving ? 'Waiting for the first words…' : 'Ready for your question.');
  $('request').disabled = busy || !canRequest || receiving;
  $('discover').disabled = busy || state.discovering || state.recording;
  $('discover').textContent = state.discovering ? 'Finding main PC…' : 'Find main PC';
  $('test-mic').disabled = state.recording;
  if (state.recording && micTest) finishMic('The meeting is using the recorder now.');
}
async function act(fn) {
  if (busy) return;
  const before = revision;
  busy = true;
  for (const id of ['paste', 'connect', 'autostart', 'discover', 'request']) $(id).disabled = true;
  try {
    const next = await fn();
    if (before === revision) render(next);
  } catch { $('message').textContent = 'The recorder could not update. Please try again.'; }
  finally {
    busy = false;
    for (const id of ['paste', 'connect', 'autostart']) $(id).disabled = false;
    if (state) {
      $('request').disabled = !state.answer.canRequest || ['loading', 'streaming'].includes(state.answer.phase);
      $('discover').disabled = state.discovering || state.recording;
    }
  }
}
// This local level check has no audio output and never sends samples over IPC.
function finishMic(message) {
  if (!micTest) return;
  const test = micTest;
  micTest = null;
  clearTimeout(test.deadline); clearInterval(test.timer);
  test.stream?.getTracks().forEach(track => track.stop());
  if (test.context) test.context.close().catch(() => {});
  $('level').value = 0;
  $('level').hidden = true;
  $('test-mic').textContent = 'Test room microphone';
  $('mic-result').textContent = message;
}
async function checkMic() {
  if (micTest) { finishMic('Microphone test stopped.'); return; }
  if (state?.recording) return;
  const test = micTest = { heard: false };
  $('test-mic').textContent = 'Stop test';
  $('mic-result').textContent = 'Opening the room microphone…';
  test.deadline = setTimeout(() => finishMic('Opening the microphone timed out. Check Windows microphone permissions.'), 10000);
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 }, video: false
    });
    if (test !== micTest) { stream.getTracks().forEach(track => track.stop()); return; }
    test.stream = stream;
    const track = stream.getAudioTracks()[0];
    track.addEventListener('ended', () => { if (micTest === test) finishMic('The microphone disconnected during the test.'); }, { once: true });
    const ctx = test.context = new AudioContext();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    const input = ctx.createMediaStreamSource(stream);
    input.connect(analyser);
    await ctx.resume();
    if (test !== micTest) return;
    const wave = new Float32Array(analyser.fftSize);
    $('mic-result').textContent = 'Speak from your meeting seat and watch the level.';
    $('level').hidden = false;
    test.timer = setInterval(() => {
      analyser.getFloatTimeDomainData(wave);
      const peak = wave.reduce((max, v) => Math.max(max, Math.abs(v)), 0);
      $('level').value = Math.min(1, Math.sqrt(peak));
      if (peak >= 0.012) test.heard = true;
    }, 100);
    clearTimeout(test.deadline);
    test.deadline = setTimeout(() => finishMic(test.heard ? 'Sound detected from the room microphone.' : 'No sound detected. Check the microphone and try speaking closer.'), 8000);
  } catch (err) {
    if (test !== micTest) return;
    const reason = { NotAllowedError: 'Windows denied microphone access. Allow desktop apps to use the microphone.',
      NotFoundError: 'Windows could not find a microphone.', NotReadableError: 'Windows could not open the microphone. It may be in use.' };
    finishMic((reason[err.name] || 'The microphone test failed.') + (err.name ? ' (' + err.name + ')' : ''));
  }
}
$('test-mic').addEventListener('click', checkMic);
$('tools').addEventListener('toggle', () => { if (!$('tools').open) finishMic('Microphone test stopped.'); });
document.addEventListener('visibilitychange', () => { if (document.hidden) finishMic('Microphone test stopped.'); });
window.addEventListener('pagehide', () => finishMic(''));
$('request').addEventListener('click', () => act(() => api.requestAnswer()));
$('discover').addEventListener('click', () => act(() => api.findMainPc()));
$('quit').addEventListener('click', () => api.quit().catch(() => { $('message').textContent = 'The recorder could not quit. Close its window to stop it.'; }));
$('paste').addEventListener('click', () => act(() => api.pasteFromClipboard()));
$('connect').addEventListener('click', () => {
  if (busy) return;
  const text = $('settings').value;
  // Do not retain the manual paste in the page after submission, even on validation failure.
  $('settings').value = '';
  act(() => api.connect(text));
});
$('autostart').addEventListener('change', () => act(() => api.setAutoStart($('autostart').checked)));
api.onState((state) => { revision++; render(state); });
const initial = revision;
api.getState().then((state) => { if (revision === initial) render(state); }).catch(() => {
  $('message').textContent = 'The recorder could not load its status. Close and reopen the recorder.';
});
