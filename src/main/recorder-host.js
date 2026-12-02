'use strict';

// Keep the authenticated socket open between meetings. Only a meeting lease gets
// audio callbacks. A connection test can use that same socket without opening a device.
function createRecorderHost({ createListener, openPairingHost, approve, onRequest, onReady, onProblem }) {
  let desired = null, bound = null, listener = null, pairing = null, lease = null, credential;
  let queue = Promise.resolve(), closed = false, retry = null, problem = '';
  const same = (a, b) => a === b || Boolean(a && b && a.host === b.host && a.port === b.port && a.token === b.token);
  // A meeting retains its chosen address, but rotating the credential revokes
  // the old connection immediately, including while the port is being rebound.
  function target() {
    if (closed) return null;
    if (!lease) return desired;
    const { host, port, token } = lease.options;
    return { host, port, token: credential || token };
  }
  const current = socket => Boolean(socket && listener === socket && bound && same(bound, target()));
  function notifyLease(state) {
    if (!lease || lease.disposed || (lease.connected && state === 'connected')) return;
    lease.connected = state === 'connected';
    lease.options.onState?.(state);
  }
  const serial = fn => { const run = queue.then(fn); queue = run.catch(() => {}); return run; };
  function report(message) {
    if (problem !== message) { problem = message; onProblem(message); }
  }
  function scheduleRetry() {
    if (closed || retry) return;
    retry = setTimeout(() => { retry = null; refresh(); }, 15000);
    retry.unref();
  }
  async function reconcile() {
    const config = target();
    if (!same(config, bound) || (!config && pairing)) {
      const oldListener = listener, oldPairing = pairing;
      listener = pairing = bound = null;
      if (oldListener && lease?.connected) notifyLease('disconnected');
      await Promise.all([oldListener?.close(), oldPairing?.close()]);
    }
    if (!config) { report(''); return; }
    if (!listener) {
      const forward = key => (...args) => { if (current(next) && lease && !lease.disposed) lease.options[key]?.(...args); };
      const next = createListener({
        host: config.host, port: config.port, token: config.token,
        onAudio: forward('onAudio'), onGap: forward('onGap'), onStatus: forward('onStatus'),
        onAnswerRequest: () => { if (current(next) && !lease?.disposed) onRequest(); },
        onState(state) {
          if (!current(next)) return;
          notifyLease(state);
          if (state === 'connected') onReady();
        }
      });
      listener = next; bound = config;
      try { await next.listen(); }
      catch (err) { listener = bound = null; await next.close(); throw err; }
    }
    if (closed || !same(config, desired) || !same(config, bound)) return;
    // The audio test suite and the manual loopback setup do not need peer discovery.
    if (!pairing && !/^(127\.|::1$)/.test(config.host)) {
      try {
        pairing = await openPairingHost({ host: config.host, port: config.port,
          token: () => {
            if (closed || !same(config, desired) || !same(config, bound)) throw new Error('Recorder settings changed.');
            return config.token;
          }, approve: (peer, signal) => !closed && same(config, desired) && same(config, target()) && approve(peer, signal) });
      } catch (err) {
        report('Automatic pairing is unavailable. ' + err.message); scheduleRetry(); return;
      }
    }
    report('');
  }
  function refresh() {
    return serial(reconcile).catch(err => { report('Recorder connection failed. ' + err.message); scheduleRetry(); });
  }
  return {
    configure(config, rotatedToken) {
      credential = rotatedToken || config?.token || credential;
      desired = config ? { host: config.host, port: config.port, token: credential } : null;
      return refresh();
    },
    problem: () => problem,
    sendAnswer(value) { return current(listener) && !lease?.disposed && Boolean(listener.sendAnswer(value)); },
    createListener(options) {
      const mine = { options, disposed: false, connected: false };
      return {
        listen: () => serial(async () => {
          if (closed || mine.disposed || lease && lease !== mine) throw new Error('The recorder is busy.');
          lease = mine;
          try {
            await reconcile();
            if (current(listener) && listener.stats().connected) notifyLease('connected');
          } catch (err) { if (lease === mine) lease = null; throw err; }
        }),
        command(name, extra) {
          if (mine.disposed || lease !== mine || !current(listener)) return false;
          const sent = listener?.command(name, extra);
          onReady();
          return Boolean(sent);
        },
        close() {
          mine.disposed = true;
          return serial(async () => {
            if (lease !== mine) return;
            lease = null;
            onReady();
            // Retire the meeting socket and its frame counters. Delayed audio from
            // this meeting must never enter a later meeting on the same connection.
            if (options.onAudio && listener) {
              const retiring = listener;
              listener = null;
              await retiring.close();
            }
            try { await reconcile(); } catch (err) { report('Recorder connection failed. ' + err.message); scheduleRetry(); }
          });
        }
      };
    },
    close() {
      closed = true; clearTimeout(retry);
      return serial(reconcile);
    }
  };
}
module.exports = { createRecorderHost };
