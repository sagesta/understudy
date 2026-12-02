'use strict';
const noop = () => {};

function createBridge({ session, remoteConfig, settings, createListener, micRemote = false, roomRemote = false, onHint = noop,
  onCaptureStatus = noop, onRoomLevel = noop, onState = noop, onTranscriptGap = noop, now = Date.now, drainMs = 250 }) {
  let listener, opening, closing, closed = false, draining = false, connected = false, wanted = 'stopped', lastCommand, stopAccepted = false;
  let lastHint = '', gapAt = -Infinity, captureStarted = false;
  let disconnectedAt = null;
  const firstFrameAfterOutage = new Set();
  const inputLostAt = new Map();
  let levelAt = -Infinity, peak = 0;
  function finishInputGap(channel) {
    if (!inputLostAt.has(channel)) return;
    const seconds = Math.max(1, Math.round((now() - inputLostAt.get(channel)) / 1000));
    inputLostAt.delete(channel);
    const source = roomRemote ? 'Room microphone' : channel === 'me' ? 'Recorder microphone' : 'Recorder computer audio';
    onTranscriptGap(channel, `[${source} was unavailable for about ${seconds} second${seconds === 1 ? '' : 's'}.]`);
  }
  function resetLevels() {
    peak = 0; levelAt = -Infinity;
    if (roomRemote) onRoomLevel(0);
  }
  function finishOutage() {
    if (disconnectedAt === null) return;
    const seconds = Math.max(1, Math.round((now() - disconnectedAt) / 1000));
    disconnectedAt = null;
    onTranscriptGap('them', `[Recorder disconnected for about ${seconds} second${seconds === 1 ? '' : 's'}. Audio from the other PC is missing.]`);
    firstFrameAfterOutage.add('them');
    if (micRemote && !roomRemote) firstFrameAfterOutage.add('me');
  }
  const hint = (message) => {
    if (!message || message === lastHint) return;
    lastHint = message;
    onHint(message);
  };
  const command = (name) => {
    if (name === 'start' || name === 'resume') captureStarted = false;
    const sent = name === 'start' || name === 'resume' ? listener.command(name, { mic: !roomRemote && micRemote, ...(roomRemote ? { room: true } : {}) }) : listener.command(name);
    lastCommand = name;
    stopAccepted = name === 'stop' && Boolean(sent);
    return sent;
  };

  function open() {
    if (closed) return Promise.reject(new Error('The remote listener is closed.'));
    if (opening) return opening;
    const { host, port } = settings.get().remote;
    opening = (async () => {
      try {
        const token = remoteConfig.token();
        listener = createListener({ token, host, port,
          // Session owns the pause gate; only the meeting's plan authorises a remote microphone.
          onAudio(channel, pcm) {
            firstFrameAfterOutage.delete(channel);
            if ((closed && !draining) || (channel !== 'them' && !(channel === 'me' && micRemote && !roomRemote))) return;
            finishInputGap(channel);
            session.pushAudio(channel, pcm);
            if (roomRemote && wanted === 'recording') {
              for (const sample of pcm) peak = Math.max(peak, Math.abs(sample) / 32768);
              const time = now();
              if (time - levelAt >= 200) { onRoomLevel(peak); peak = 0; levelAt = time; }
            }
          },
          onGap(channel, blocks) {
            if (!closed && wanted === 'recording' && blocks > 0 && !firstFrameAfterOutage.has(channel) && (channel === 'them' || micRemote && !roomRemote)) {
              // Each recorder frame carries 100 ms of audio.
              onTranscriptGap(channel, `[About ${blocks / 10} seconds of audio from the other PC was lost.]`);
            }
            const time = now();
            if (closed || time - gapAt < 20000) return;
            gapAt = time;
            hint('Some audio from the other PC was lost.');
          },
          onStatus({ state, hint: message, channel }) {
            if (closed || (channel !== undefined && channel !== 'them' && !(channel === 'me' && micRemote && !roomRemote))) return;
            // Older recorders announce off at login and again if their capture window fails.
            if (!channel && wanted === 'recording' && state === 'off') {
              if (!captureStarted) return;
              state = 'error';
              message = message || 'Audio capture stopped on the recorder. Pause and resume to try again.';
            }
            if (state === 'starting' || state === 'on') captureStarted = true;
            // Even an authenticated recorder must not echo its credential into a window.
            const cleanHint = message ? message.replaceAll(token, '[removed]') : '';
            if (wanted === 'recording' && (state === 'lost' || state === 'error')) {
              const affected = channel ? [channel] : micRemote && !roomRemote ? ['them', 'me'] : ['them'];
              for (const ch of affected) if (!inputLostAt.has(ch)) inputLostAt.set(ch, now());
              resetLevels();
            }
            onCaptureStatus(state, cleanHint, channel);
            if (cleanHint) hint(cleanHint);
          },
          onState(state) {
            connected = !closed && state === 'connected';
            if (!closed) {
              if (connected) {
                finishOutage();
                lastCommand = undefined;
                stopAccepted = false;
                if (wanted === 'recording') command('start');
                else if (wanted === 'paused') command('pause');
                hint('The recorder on the other PC is connected.');
              } else if (state === 'disconnected' && wanted !== 'stopped') {
                for (const ch of inputLostAt.keys()) finishInputGap(ch);
                resetLevels();
                if (wanted === 'recording') disconnectedAt ??= now();
                hint('The recorder on the other PC is not connected. Its audio is missing until it is back.');
              }
            }
            onState(state);
          }
        });
        await listener.listen();
      } catch {
        closed = true; draining = false; connected = false; wanted = 'stopped';
        if (listener) { try { await listener.close(); } catch { /* keep the plain bind error */ } }
        throw new Error(`Could not listen on ${host}:${port}. Check the Tailscale address in Settings, or whether another program uses that port.`);
      }
    })();
    return opening;
  }

  function setWanted(value) {
    if (closed) return;
    if (!['recording', 'paused', 'stopped'].includes(value)) throw new TypeError('Unknown remote recording state.');
    const previous = wanted;
    wanted = value;
    if (value === 'recording' && !connected) {
      disconnectedAt ??= now();
      onState('waiting');
    } else finishOutage();
    if (value !== 'recording') {
      for (const ch of inputLostAt.keys()) finishInputGap(ch);
      resetLevels();
    }
    if (connected && value === 'recording') onCaptureStatus('starting', '');
    if (connected) command(value === 'recording' ? (previous === 'paused' ? 'resume' : 'start') : value === 'paused' ? 'pause' : 'stop');
  }

  function close() {
    if (closing) return closing;
    // Stop once and block reconnect callbacks while the recorder drains its last audio and the listener closes.
    finishOutage();
    for (const ch of inputLostAt.keys()) finishInputGap(ch);
    resetLevels();
    const shouldDrain = connected && (lastCommand === 'stop' ? stopAccepted : command('stop'));
    closed = true; connected = false; wanted = 'stopped';
    draining = Boolean(shouldDrain && drainMs > 0);
    closing = (async () => {
      if (opening) { try { await opening; } catch { /* a failed bind is already closed */ } }
      if (draining) await new Promise((resolve) => setTimeout(resolve, drainMs));
      draining = false;
      if (listener) await listener.close();
    })();
    return closing;
  }
  return { open, setWanted, close, state: () => ({ wanted, connected }) };
}

module.exports = { createBridge };
