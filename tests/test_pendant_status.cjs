'use strict';
// The "is my pendant alive?" line and the local record of commands sent to the pendant.
const test = require('node:test'), assert = require('node:assert/strict'), path = require('node:path'), fs = require('node:fs'), os = require('node:os');
const esbuild = require('esbuild');
const { createPendantLog } = require('../electron/pendant_log.cjs');
function load(entry) {
  const out = esbuild.buildSync({ entryPoints: [path.join(__dirname, '..', entry)], bundle: true, write: false, format: 'cjs', platform: 'node', logLevel: 'silent' });
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', out.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}
const { pendantLine } = load('src/format.ts');
const NOW = Date.UTC(2026, 11, 8, 19, 0, 0), MIN = 60000;
const vitals = extra => ({ heardMs: NOW - 4 * MIN, battery: { percent: 93, atMs: NOW - 4 * MIN, charging: false }, recording: { on: true, atMs: NOW - 5 * MIN }, ...extra });
const line = (v, extra) => pendantLine({ vitals: v, connected: true, copying: false, micFault: false, cadenceMinutes: 15, now: NOW, ...extra });

test('fresh word from a connected pendant is given in the present tense, with battery and its age', () => {
  const on = line(vitals());
  assert.equal(on.tone, 'ok'); assert.equal(on.head, 'Pendant is recording');
  assert.deepEqual(on.details, ['93% battery', 'last report 4 minutes ago']);
  assert.match(on.hint, /light can be off while it works/);
  assert.equal(line(vitals({ recording: { on: false, atMs: NOW } })).head, 'Pendant is on, waiting for speech');
  assert.equal(line(vitals({ recording: undefined })).head, 'Pendant is on', 'a state the pendant did not report is not invented');
  assert.equal(line(vitals({ battery: { percent: 100, atMs: NOW, charging: true } })).details[0], '100% battery, charging');
  assert.deepEqual(line(vitals({ restarts: { lastMs: NOW - 10 * MIN, lastDay: 5 } })).details, ['93% battery', 'last report 4 minutes ago', 'restarted 10 minutes ago']);
  assert.equal(line(vitals({ restarts: { lastMs: NOW - 90 * MIN, lastDay: 5 } })).details.length, 2, 'an old restart is not news');
});

test('older word is never shown as the present: past tense first, then a plain warning', () => {
  // 25 minutes: past one sync interval, so no longer "is recording".
  const older = line(vitals({ heardMs: NOW - 25 * MIN }));
  assert.equal(older.tone, 'off'); assert.equal(older.head, 'Pendant last reported 25 minutes ago');
  assert.deepEqual(older.details, ['93% battery then', 'it was recording']);
  // Fresh report but not connected: the pendant may have left or died since.
  const away = line(vitals(), { connected: false });
  assert.equal(away.tone, 'off'); assert.equal(away.head, 'Pendant last reported 4 minutes ago'); assert.equal(away.details.at(-1), 'not connected right now');
  const quiet = line(vitals({ heardMs: NOW - 3 * 60 * MIN }), { connected: false });
  assert.equal(quiet.tone, 'warn'); assert.equal(quiet.head, 'No word from your pendant for 3 hours');
  assert.deepEqual(quiet.details, ['93% battery then', 'it was recording', 'Not connected: bring it near this PC and check it is charged']);
  assert.equal(line(vitals({ heardMs: NOW - 3 * 60 * MIN }), { autoSync: false }).details.at(-1), 'Automatic sync is off: use Sync now');
  // A once-a-day sync never stretches the present tense: 2 hours old is not "is recording".
  const daily = line(vitals({ heardMs: NOW - 2 * 60 * MIN }), { cadenceMinutes: 1440 });
  assert.equal(daily.tone, 'off'); assert.equal(daily.head, 'Pendant last reported 2 hours ago');
  assert.equal(line(vitals({ heardMs: NOW - 31 * MIN }), { cadenceMinutes: 1440 }).tone, 'off', 'present tense ends at 30 minutes whatever the interval');
});

test('freshness is measured on this PC’s clock, so a wrong pendant clock cannot fake or hide life', () => {
  // The pendant clock is far behind (a restart before its clock was set), but this PC reached it 2 minutes ago.
  const behind = line(vitals({ heardMs: NOW - 9 * 3600 * 1000, contactMs: NOW - 2 * MIN }));
  assert.equal(behind.tone, 'ok'); assert.deepEqual(behind.details, ['93% battery', 'last report 2 minutes ago']);
  // A page stamped in the future is not believed: without it there is no word at all.
  const ahead = line(vitals({ heardMs: NOW + 6 * 3600 * 1000 }));
  assert.equal(ahead.tone, 'off'); assert.equal(ahead.head, 'Pendant connected');
  assert.equal(line(vitals({ heardMs: NOW + 6 * 3600 * 1000, contactMs: NOW - 50 * MIN })).tone, 'warn', 'and the last real contact decides');
  // A copy or a PC stream in progress is word from the pendant, whatever the last report says.
  const copying = line(vitals({ heardMs: NOW - 3 * 60 * MIN }), { copying: true });
  assert.equal(copying.tone, 'ok'); assert.deepEqual(copying.details, ['93% battery', 'copying from it now']);
});

test('a microphone fault and no pendant at all each get their own words', () => {
  for (const v of [vitals(), null]) {
    const fault = pendantLine({ vitals: v, connected: true, copying: false, micFault: true, now: NOW });
    assert.equal(fault.tone, 'warn'); assert.equal(fault.head, 'Pendant microphone has stopped'); assert.match(fault.details[0], /not recording/);
  }
  const none = pendantLine({ vitals: null, connected: false, copying: false, micFault: false, now: NOW });
  assert.deepEqual([none.tone, none.head, none.details], ['off', 'No pendant connected', ['Connect it on the Device page']]);
  assert.equal(pendantLine({ vitals: { heardMs: null, contactMs: null }, connected: true, copying: false, micFault: false, now: NOW }).head, 'Pendant connected');
});

test('the command log records what was sent, by whom and when, and nothing else', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pendant-log-')), file = path.join(dir, 'audio', '.pendant-commands.json');
  let now = NOW;
  const log = createPendantLog({ file, now: () => now, max: 3 });
  log.add('restart', 'automatic', true); now += MIN;
  log.add('free', 'automatic', true, 2265); now += MIN;
  log.add('light', 'you', true, 40); now += MIN;
  assert.equal(log.add('factory_reset', 'you'), null, 'unknown commands are not recorded');
  assert.equal(log.add('restart', 'someone'), null);
  log.add('connect', 'you', false, 'AA:BB:CC:DD:EE:FF');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(saved.map(e => e.command), ['free', 'light', 'connect'], 'bounded: the oldest entry leaves');
  assert.deepEqual(saved[0], { at: new Date(NOW + MIN).toISOString(), command: 'free', origin: 'automatic', ok: true, count: 2265 });
  assert.deepEqual(Object.keys(saved[2]), ['at', 'command', 'origin', 'ok'], 'text never rides along: no address, no name');
  const reopened = createPendantLog({ file, now: () => now, max: 3 });
  assert.equal(reopened.last('free').count, 2265); assert.equal(reopened.last('restart'), null);
  assert.equal(reopened.recent(NOW + 2 * MIN).length, 2);
  fs.writeFileSync(file, '{not json');
  assert.deepEqual(createPendantLog({ file }).recent(), [], 'a damaged file starts an empty log instead of failing a pendant command');
  fs.rmSync(dir, { recursive: true, force: true });
});
