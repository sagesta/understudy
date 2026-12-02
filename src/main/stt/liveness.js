'use strict';
// A socket can stay open long after the network under it has gone (Wi-Fi change, VPN reconnect, a router
// hiccup): audio sent into it is lost and nothing says so. A WebSocket endpoint must answer a ping (RFC 6455),
// so hearing nothing at all for deadMs while pinging means the connection is dead. It is then ended, which runs
// the stream's normal reconnect. Speech that never got through is counted, so the transcript can say so.
const PING_MS = 5000;
const DEAD_MS = 15000;
const GAP_MIN_SECONDS = 2; // a second lost at a reconnect is not worth a line in the transcript

class Liveness {
  constructor({ pingMs = PING_MS, deadMs = DEAD_MS, now = Date.now } = {}) {
    this.pingMs = pingMs; this.deadMs = deadMs; this.now = now;
    this.timer = null; this.heardAt = 0; this.unheard = 0; this.lost = 0;
  }

  // Start watching a socket that has just opened. onDead is called once, with the timer already stopped.
  watch(ws, onDead) {
    this.stop();
    this.heard();
    ws.on('pong', () => this.heard());
    this.timer = setInterval(() => {
      if (ws.readyState !== 1) return; // only an open socket is judged
      if (this.now() - this.heardAt > this.deadMs) { this.stop(); this.closed(); onDead(); return; }
      try { ws.ping(); } catch { /* the close handler deals with a broken socket */ }
    }, this.pingMs);
    this.timer.unref?.();
  }

  heard() { this.heardAt = this.now(); this.unheard = 0; }
  sent(seconds) { this.unheard += seconds; }       // audio written to the socket, not yet answered
  dropped(seconds) { this.lost += seconds; }       // audio that never reached the socket
  closed() { this.lost += this.unheard; this.unheard = 0; } // the connection ended: what was not answered is gone
  stop() { clearInterval(this.timer); this.timer = null; }

  // The transcript line for speech lost since the last call, or null when too little was lost to mention.
  takeGap() {
    const s = Math.round(this.lost);
    this.lost = 0;
    if (s < GAP_MIN_SECONDS) return null;
    return `[The transcription service could not be reached, so about ${s} seconds of audio was not transcribed here.]`;
  }
}

module.exports = { Liveness, PING_MS, DEAD_MS };
