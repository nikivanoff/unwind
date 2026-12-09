'use strict';
// Paces full-state updates to the window.
//
// The window gets the whole app state (every recording with its transcript,
// every capture: 7 MB for a 1,250-recording library) on each change. Sent on
// every event with no pacing, a long pendant copy queued thousands of them
// faster than the page could apply them; its memory grew until Windows
// flagged a leak and the page process died, leaving a blank window
// (2026-12-08, 0.3.7, a 7,973-page copy).
//
// The pump sends one update at a time: the next only after the window has
// acknowledged the last (or ackTimeout), never closer together than minGap,
// and rarely (hiddenGap) while the window is hidden or minimized. Any number
// of requests in between collapse into one update built at send time, so the
// window always ends on the newest state.
class StatePump {
  // send(): build and send the newest state; return false when there is no window to send to.
  constructor({ send, visible = () => true, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, minGap = 300, hiddenGap = 5000, ackTimeout = 2000 }) {
    Object.assign(this, { send, visible, now, setTimer, clearTimer, minGap, hiddenGap, ackTimeout });
    this.pending = false; this.inFlight = false; this.sentAt = -Infinity; this.timer = null; this.sent = 0;
  }
  request() { this.pending = true; this.pump(); }
  // The window applied the last update.
  ack() { this.inFlight = false; this.wake(); }
  // The window was reloaded or shown again: nothing is in flight, send soon.
  reset() { this.inFlight = false; this.wake(); }
  wake() { if (this.timer) { this.clearTimer(this.timer); this.timer = null; } this.pump(); }
  pump() {
    if (!this.pending || this.timer) return;
    const now = this.now(), gap = this.visible() ? this.minGap : this.hiddenGap;
    const wait = Math.max(this.sentAt + gap - now, this.inFlight ? this.sentAt + this.ackTimeout - now : 0);
    if (wait > 0) { this.timer = this.setTimer(() => { this.timer = null; this.pump(); }, wait); this.timer?.unref?.(); return; }
    this.pending = false; this.inFlight = true; this.sentAt = now;
    if (this.send() === false) this.inFlight = false; else this.sent++;
  }
}

module.exports = { StatePump };
