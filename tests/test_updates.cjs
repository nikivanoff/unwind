'use strict';
// The update check: reads only the newest public release's version and never breaks the app when it fails.
const test = require('node:test'), assert = require('node:assert/strict');
const { createUpdateChecker, isNewer, parseVersion, LATEST_URL } = require('../electron/updates.cjs');

const reply = (status, body) => async () => ({ status, json: async () => body });
const checker = (fetchImpl, extra = {}) => createUpdateChecker({ currentVersion: '0.3.19', enabled: () => true, fetchImpl, now: () => 1000, ...extra });

test('versions compare by number, not by text', () => {
  assert.equal(isNewer('0.3.20', '0.3.19'), true);
  assert.equal(isNewer('v0.10.0', '0.9.9'), true);
  assert.equal(isNewer('0.3.19', '0.3.19'), false);
  assert.equal(isNewer('0.3.18', '0.3.19'), false);
  assert.equal(isNewer('1.0.0-beta', '0.3.19'), false);
  assert.equal(parseVersion('release'), null);
});

test('a newer release is offered with a link built from its version, not from the reply', async () => {
  let seen;
  const c = checker(async (url, opts) => { seen = { url, opts }; return { status: 200, json: async () => ({ tag_name: 'v0.3.21', html_url: 'https://evil.example/x' }) }; });
  const s = await c.check();
  assert.equal(seen.url, LATEST_URL);
  assert.equal(seen.opts.redirect, 'error');
  assert.deepEqual(Object.keys(seen.opts.headers).sort(), ['accept', 'user-agent']);
  assert.equal(seen.opts.headers['user-agent'], 'UnWind');
  assert.equal(s.available, true);
  assert.equal(s.latest, '0.3.21');
  assert.equal(s.url, 'https://github.com/nikivanoff/unwind/releases/tag/v0.3.21');
  assert.equal(s.checkedAt, 1000);
});

test('the same or an older release offers nothing', async () => {
  assert.equal((await checker(reply(200, { tag_name: 'v0.3.19' })).check()).available, false);
  const older = await checker(reply(200, { tag_name: 'v0.3.2' })).check();
  assert.equal(older.available, false);
  assert.equal(older.url, '');
});

test('failures are recorded, never thrown, and offer nothing', async () => {
  for (const f of [reply(404, {}), reply(200, { tag_name: 'nightly' }), reply(200, null), async () => { throw new Error('offline'); }]) {
    const s = await checker(f).check();
    assert.equal(s.available, false);
    assert.equal(s.checking, false);
    assert.ok(s.error);
  }
});

test('with the switch off the schedule makes no request, but Check now still asks', async () => {
  let calls = 0, fire;
  const c = createUpdateChecker({ currentVersion: '0.3.19', enabled: () => false, fetchImpl: async () => { calls++; return { status: 200, json: async () => ({ tag_name: 'v0.4.0' }) }; }, setTimer: fn => { fire = fn; return {}; }, clearTimer: () => {} });
  c.start(0);
  await fire();
  assert.equal(calls, 0);
  assert.equal(c.snapshot().enabled, false);
  assert.equal((await c.check()).available, true);
  assert.equal(calls, 1);
});

test('the schedule checks when switched on and plans the next day', async () => {
  const timers = [];
  let calls = 0;
  const c = createUpdateChecker({ currentVersion: '0.3.19', enabled: () => true, fetchImpl: async () => { calls++; return { status: 200, json: async () => ({ tag_name: 'v0.3.19' }) }; }, setTimer: (fn, ms) => { timers.push({ fn, ms }); return {}; }, clearTimer: () => {} });
  c.start(60000);
  assert.equal(timers[0].ms, 60000);
  await timers[0].fn();
  assert.equal(calls, 1);
  assert.equal(timers.at(-1).ms, 24 * 60 * 60 * 1000);
});
