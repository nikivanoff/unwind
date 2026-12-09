'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { StatePump } = require('../electron/state_pump.cjs');

function rig(options = {}) {
  let now = 0, timers = [], visible = true; const sends = [];
  const pump = new StatePump({ send: () => { sends.push(now); return options.noWindow ? false : undefined; }, visible: () => visible, now: () => now,
    setTimer: (fn, ms) => { const t = { fn, at: now + ms }; timers.push(t); return t; }, clearTimer: t => { timers = timers.filter(x => x !== t); } });
  const advance = ms => { const end = now + ms; for (;;) { const due = timers.filter(t => t.at <= end).sort((a, b) => a.at - b.at)[0]; if (!due) break; timers = timers.filter(t => t !== due); now = due.at; due.fn(); } now = end; };
  return { pump, sends, advance, hide: () => { visible = false; }, show: () => { visible = true; } };
}

test('a flood of updates becomes one at a time: the next only after the window acknowledged the last', () => {
  const r = rig();
  for (let i = 0; i < 5000; i++) r.pump.request();          // a long copy's progress events
  assert.deepEqual(r.sends, [0], 'the first goes at once, the rest wait');
  r.advance(1000);
  assert.deepEqual(r.sends, [0], 'nothing more while the window has not applied it');
  r.pump.ack();
  assert.deepEqual(r.sends, [0, 1000], 'one collapsed update with the newest state');
  r.advance(5000);
  assert.equal(r.sends.length, 2, 'nothing left to send');
});

test('a window that never answers still gets an update every 2 s, never a queue', () => {
  const r = rig();
  r.pump.request(); r.pump.request();
  r.advance(1999); assert.equal(r.sends.length, 1);
  r.advance(1); assert.deepEqual(r.sends, [0, 2000]);
});

test('updates are at least 300 ms apart, and rare while the window is hidden', () => {
  const r = rig();
  r.pump.request(); r.pump.ack(); r.pump.request();
  assert.equal(r.sends.length, 1); r.advance(300); assert.deepEqual(r.sends, [0, 300]);
  r.pump.ack(); r.hide(); r.pump.request();
  r.advance(4000); assert.equal(r.sends.length, 2, 'hidden: wait');
  r.show(); r.pump.wake();
  assert.equal(r.sends.length, 3, 'shown again: the newest state at once');
});

test('with no window nothing is in flight, and a reload starts clean', () => {
  const r = rig({ noWindow: true });
  r.pump.request(); assert.equal(r.pump.inFlight, false); assert.equal(r.pump.sent, 0);
  const live = rig(); live.pump.request(); live.pump.request(); live.advance(500); live.pump.reset();
  assert.deepEqual(live.sends, [0, 500]);
});
