// Pure UI helpers exported from the React components, bundled with esbuild so node --test can run them.
const test = require('node:test'), assert = require('node:assert/strict'), path = require('node:path');
const esbuild = require('esbuild');
const root = path.join(__dirname, '..');
function load(entry) {
  const out = esbuild.buildSync({ entryPoints: [path.join(root, entry)], bundle: true, write: false, format: 'cjs', platform: 'node', jsx: 'automatic', loader: { '.css': 'empty' }, logLevel: 'silent' });
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', out.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}
const { isLibraryPlaceholder } = load('src/App.tsx');
const { nextReadySpan } = load('src/Lifelog.tsx');
const { mergeReminderOverrides } = load('src/Reminders.tsx');

test('library hides only evidence placeholders without audio', () => {
  const base = { status: 'ready', duration: 0, bytes: 0, audioAvailable: false };
  assert.equal(isLibraryPlaceholder({ ...base, evidenceOnly: true }), true);
  assert.equal(isLibraryPlaceholder({ ...base, groupEvidence: true }), true);
  assert.equal(isLibraryPlaceholder({ ...base, groupEvidence: true, audioAvailable: true }), false);
  // a copy's part 1 (group root) whose audio is missing or failed validation stays visible
  assert.equal(isLibraryPlaceholder({ ...base, partIndex: 1, duration: 300, bytes: 0 }), false);
  assert.equal(isLibraryPlaceholder({ ...base, groupEvidence: true, partIndex: 1, duration: 300 }), false);
  assert.equal(isLibraryPlaceholder({ ...base, groupEvidence: true, partIndex: 1, bytes: 4096 }), false);
  assert.equal(isLibraryPlaceholder({ ...base, evidenceOnly: true, audioValidationError: 'bad header' }), false);
  assert.equal(isLibraryPlaceholder({ ...base, evidenceOnly: true, status: 'error' }), false);
  // per-sync placeholders as the app really stores them: informational error, interrupted status, warnings
  assert.equal(isLibraryPlaceholder({ ...base, groupEvidence: true, evidenceOnly: true, status: 'interrupted', captureInterrupted: true, error: 'Playable audio is stored in linked parts. This entry retains transfer evidence only.' }), true);
  assert.equal(isLibraryPlaceholder({ ...base, evidenceOnly: true, status: 'ready', error: 'These pages are already in verified local copies.' }), true);
  assert.equal(isLibraryPlaceholder({ ...base, evidenceOnly: true, captureWarning: 'gaps' }), true);
  assert.equal(isLibraryPlaceholder({ ...base }), false);
});

test('conversation playback skips spans with no ready audio', () => {
  const spans = [{ sessionId: 'a' }, { sessionId: 'missing' }, { sessionId: 'b' }, { sessionId: 'missing' }];
  const ready = id => id !== 'missing';
  assert.equal(nextReadySpan(spans, 0, ready), 0);
  assert.equal(nextReadySpan(spans, 1, ready), 2);
  assert.equal(nextReadySpan(spans, 3, ready), -1);
  assert.equal(nextReadySpan([{ sessionId: 'missing' }, { sessionId: 'a' }], 0, ready), 1); // Play conversation starts at the first ready span
});

test('a late getReminders response does not undo an optimistic status change', () => {
  const overrides = new Map();
  const stale = [{ id: 'r1', status: 'suggested' }, { id: 'r2', status: 'suggested' }];
  overrides.set('r1', { status: 'accepted' }); // write in flight while fetch #1 is outstanding
  assert.deepEqual(mergeReminderOverrides(stale, overrides, 1).map(i => i.status), ['accepted', 'suggested']);
  overrides.get('r1').settledFetch = 1; // write succeeded; fetch #1 was the newest issued
  assert.equal(mergeReminderOverrides(stale, overrides, 1)[0].status, 'accepted');
  assert.equal(overrides.has('r1'), true);
  const fresh = [{ id: 'r1', status: 'done' }, { id: 'r2', status: 'suggested' }];
  assert.equal(mergeReminderOverrides(fresh, overrides, 2)[0].status, 'done'); // a fetch issued after the write is authoritative
  assert.equal(overrides.has('r1'), false);
});

const fmt = load('src/format.ts');
const lifelog = load('src/Lifelog.tsx');

test('count labels agree with their number', () => {
  assert.equal(fmt.plural(1, 'part'), '1 part');
  assert.equal(fmt.plural(2, 'part'), '2 parts');
  assert.equal(fmt.plural(0, 'copy', 'copies'), '0 copies');
  assert.equal(fmt.plural(1204, 'frame'), `${(1204).toLocaleString()} frames`);
  // a conversation whose spans all sit in one part file reads "1 part", never "1 parts"
  assert.equal(lifelog.partsLabel([{ sessionId: 'a' }, { sessionId: 'a' }]), '1 part');
  assert.equal(lifelog.partsLabel([{ sessionId: 'a' }, { sessionId: 'b' }, { sessionId: 'b' }]), '2 parts');
  assert.equal(lifelog.partsLabel([{ sessionId: 'a' }]), '');
  assert.equal(fmt.roughLength(6.2), '6 sec');
  assert.equal(fmt.roughLength(0), '1 sec');
  assert.equal(fmt.roughLength(300), '5 min');
});

test('resolved due dates read as a short local date and keep the phrase as tooltip', () => {
  const now = new Date(2026, 10, 26);
  assert.equal(fmt.dueDateLabel('2026-11-27', now), 'Fri, Nov 27');
  assert.equal(fmt.dueDateLabel('2027-01-04', now), 'Mon, Jan 4, 2027');
  assert.equal(fmt.dueDateLabel('2026-02-30', now), null);
  assert.equal(fmt.dueDateLabel('next week', now), null);
  assert.equal(fmt.dueDateLabel(undefined, now), null);
  assert.deepEqual(fmt.dueDisplay({ due: 'Friday', dueDate: '2026-11-27' }, now), { text: 'Fri, Nov 27', title: 'Friday' });
  assert.deepEqual(fmt.dueDisplay({ dueText: 'tomorrow', dueDate: '2026-11-27' }, now), { text: 'Fri, Nov 27', title: 'tomorrow' });
  assert.deepEqual(fmt.dueDisplay({ due: 'next week' }, now), { text: 'next week', title: undefined });
  assert.deepEqual(fmt.dueDisplay({ due: 'soon', dueDate: 'garbage' }, now), { text: 'soon', title: undefined });
  assert.equal(fmt.dueDisplay({ due: '' }, now), null);
  assert.equal(fmt.dueDisplay({}, now), null);
});

test('consecutive brief conversations collapse into one row; a lone one stays a card', () => {
  const c = (id, brief) => ({ id, ...(brief ? { brief: true } : {}) });
  const rows = fmt.groupBriefConversations([c('a', true), c('b', true), c('c', true), c('d'), c('e', true), c('f'), c('g', true), c('h', true)]);
  assert.deepEqual(rows.map(r => r.kind === 'brief' ? r.conversations.map(x => x.id).join('') : r.conversation.id), ['abc', 'd', 'e', 'f', 'gh']);
  assert.equal(rows[0].id, 'brief-a');
  assert.deepEqual(fmt.groupBriefConversations([c('x'), c('y')]).map(r => r.kind), ['conversation', 'conversation']); // field absent: nothing collapses
  assert.deepEqual(fmt.groupBriefConversations([]), []);
});

test('duplicate entries name each copy and degrade without scan fields', () => {
  const sessions = [{ id: 's1', title: 'Morning walk', createdAt: '2026-11-25T15:49:00.000Z', duration: 300, partIndex: 2 }];
  const [full, fallback, missing, bare] = fmt.duplicateEntries([
    { sessionId: 's1', title: 'Scan title', createdAt: '2026-11-24T10:00:00.000Z', duration: 12 },
    { sessionId: 's1' },
    { sessionId: 'gone', title: '', duration: Number.NaN, createdAt: 'not a date' },
    { sessionId: 'gone2' },
  ], sessions);
  assert.deepEqual(full, { sessionId: 's1', title: 'Scan title', createdAt: '2026-11-24T10:00:00.000Z', duration: 12, listed: true });
  // without a scan title the listed session names it the way main.cjs duplicateTitle() does: "Title · Part N"
  assert.deepEqual(fallback, { sessionId: 's1', title: 'Morning walk · Part 2', createdAt: '2026-11-25T15:49:00.000Z', duration: 300, listed: true });
  assert.deepEqual(missing, { sessionId: 'gone', title: 'Untitled recording', createdAt: null, duration: null, listed: false });
  assert.equal(bare.listed, false);
  assert.deepEqual(fmt.duplicateEntries(undefined, sessions), []);
});

// Renders a named export of a renderer module to static HTML (no DOM, no effects).
function renderer(file, name) {
  const out = esbuild.buildSync({ stdin: { contents: `import { createElement } from 'react'; import { renderToStaticMarkup } from 'react-dom/server'; import { ${name} } from './${file}'; export const render = props => renderToStaticMarkup(createElement(${name}, props));`, resolveDir: root, loader: 'tsx' }, bundle: true, write: false, format: 'cjs', platform: 'node', jsx: 'automatic', loader: { '.css': 'empty' }, logLevel: 'silent' });
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', out.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports.render;
}

test('the duplicate list names a multi-part copy with its part number once', () => {
  const render = renderer('src/App', 'DuplicateList');
  // scan item exactly as main.cjs findDuplicates builds it: duplicateTitle() already appended the part
  const items = [{ sessionId: 'a', title: 'Morning walk · Part 2', duration: 300, createdAt: '2026-11-25T15:49:00.000Z' }, { sessionId: 'b' }];
  const sessions = [{ id: 'a', title: 'Morning walk', partIndex: 2, createdAt: '2026-11-25T15:49:00.000Z', duration: 300 }, { id: 'b', title: 'Evening', partIndex: 3, createdAt: '2026-11-25T18:00:00.000Z', duration: 61 }];
  const html = render({ items, sessions, selectedId: 'a', onOpen: () => {} });
  assert.match(html, /<strong>Morning walk · Part 2<\/strong>/);
  assert.match(html, /<strong>Evening · Part 3<\/strong>/);
  assert.doesNotMatch(html, /Part \d · Part/);
  assert.match(html, /05:00/); assert.match(html, /01:01/);
  assert.match(html, /aria-pressed="true"/);
});

test('an opened short-clips group stays open when a newer clip joins or a member stops being brief', () => {
  const c = (id, brief = true) => ({ id, ...(brief ? { brief: true } : {}) });
  const [row] = fmt.groupBriefConversations([c('a'), c('b'), c('c')]);
  const open = fmt.toggleBriefRow(new Set(), row);
  assert.equal(fmt.briefRowOpen(row, open), true);
  const [grown] = fmt.groupBriefConversations([c('new'), c('a'), c('b'), c('c')]); // sync adds a newer clip: row id changes
  assert.notEqual(grown.id, row.id);
  assert.equal(fmt.briefRowOpen(grown, open), true);
  const rows = fmt.groupBriefConversations([c('a', false), c('b'), c('c')]); // the newest clip got speech
  assert.equal(fmt.briefRowOpen(rows[1], open), true);
  const closed = fmt.toggleBriefRow(open, grown);
  assert.equal(fmt.briefRowOpen(grown, closed), false);
  assert.equal(closed.size, 0, 'closing forgets every member, so no stale ids remain');
  assert.equal(fmt.briefRowOpen(row, new Set()), false);
});

test('the top-bar copy indicator is not a live region that re-announces its timer', () => {
  const render = renderer('src/App', 'CaptureStrip');
  const html = render({ stored: true, seconds: 7, onView: () => {} });
  assert.match(html, /Stored copy active/); assert.match(html, /00:07 copied/);
  assert.doesNotMatch(html, /role="(status|alert|log|timer)"|aria-live/);
  assert.match(render({ stored: false, seconds: 65, onView: () => {} }), /01:05 \/ 10:00/);
});

test('a toast ignores the pointer until it has been on screen briefly', () => {
  const render = renderer('src/App', 'Toast');
  const html = render({ tone: 'error', role: 'alert', icon: null, label: 'Dismiss error', onDismiss: () => {}, children: 'Boom' });
  assert.match(html, /class="banner error"/, 'first paint is unarmed: no click lands on a toast that just appeared under the pointer');
  assert.match(html, /role="alert"/); assert.match(html, /aria-label="Dismiss error"/);
});

test('notices can be dismissed for the session but come back when they recur', () => {
  const notices = ['2 stored copies hold no playable audio; their encrypted evidence is kept', 'An interrupted recording left a file that could not be turned into audio', { odd: true }];
  let dismissed = new Set([notices[0]]);
  assert.deepEqual(fmt.visibleNotices(notices, dismissed), [notices[1], 'There is a new desktop notification.']);
  assert.equal(fmt.pruneDismissed(dismissed, notices), dismissed); // still reported: unchanged identity, no re-render loop
  dismissed = fmt.pruneDismissed(dismissed, [notices[1]]); // the backend dropped it
  assert.equal(dismissed.size, 0);
  assert.deepEqual(fmt.visibleNotices([notices[0], notices[0]], dismissed), [notices[0]]); // recurs: shown again, once
  assert.deepEqual(fmt.visibleNotices(['3 stored copies hold no playable audio; their encrypted evidence is kept'], new Set([notices[0]])).length, 1); // a changed count is a new notice
});

test('status banners float and the copy indicator sits in the top bar, so pages never shift', () => {
  const fs = require('node:fs');
  const app = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8'), css = fs.readFileSync(path.join(root, 'src/styles.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const topbar = app.slice(app.indexOf('<header className="topbar">'), app.indexOf('</header>', app.indexOf('<header className="topbar">')));
  assert.ok(topbar.includes('<CaptureStrip'), 'the active-copy strip renders inside the fixed-height header');
  assert.equal(app.split('<CaptureStrip').length, 2, 'and nowhere above the page content');
  const stack = app.slice(app.indexOf('<div className="toast-stack"'), app.indexOf('</div>\n', app.lastIndexOf('<Toast tone="notice"')));
  for (const tone of ['error', 'success', 'notice']) assert.ok(stack.includes(`<Toast tone="${tone}"`), `${tone} lives in the toast stack`);
  assert.equal(app.split('className="banner ').length, 1, 'no in-flow banners remain');
  assert.equal(app.split('className={`banner ').length, 2, 'only the Toast component draws a banner');
  const rule = sel => [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)].filter(m => m[1].trim() === sel).map(m => m[2]).join(';');
  // The stack floats at the bottom right, away from the page headings' action buttons at the top right, and the
  // page reserves room below its content for it, so anything it covers can be scrolled clear without moving content.
  assert.match(rule('.toast-stack'), /position:fixed;/);
  assert.match(rule('.toast-stack'), /(^|;)bottom:/); assert.doesNotMatch(rule('.toast-stack'), /(^|;)top:/);
  assert.match(rule('.main'), /padding-bottom:var\(--toast-reserve/);
  assert.match(rule('.toast-stack .banner'), /pointer-events:none/, 'a toast that just appeared cannot take a click');
  assert.match(rule('.toast-stack .banner.armed'), /pointer-events:auto/);
});

test('the Library count badge has its own text color in both nav states', () => {
  const css = require('node:fs').readFileSync(path.join(root, 'src/styles.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = sel => [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)].filter(m => m[1].trim() === sel).map(m => m[2]).join(';');
  assert.match(rules('.nav-count'), /(^|;)color:#/, 'inactive badge text no longer inherits the pale nav color');
  assert.match(rules('.nav-count'), /background:#2c4a4f/);
  assert.match(rules('.nav-item.active .nav-count'), /color:#1b4332/);
});

test('lifelog cards render collapsed short clips, "1 part" and resolved due dates', () => {
  const out = esbuild.buildSync({ stdin: { contents: "import { createElement } from 'react'; import { renderToStaticMarkup } from 'react-dom/server'; import { Lifelog } from './src/Lifelog'; export const render = props => renderToStaticMarkup(createElement(Lifelog, props));", resolveDir: root, loader: 'tsx' }, bundle: true, write: false, format: 'cjs', platform: 'node', jsx: 'automatic', loader: { '.css': 'empty' }, logLevel: 'silent' });
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', out.outputFiles[0].text)(mod, mod.exports, require);
  const t0 = new Date(2026, 10, 25, 15, 0).getTime();
  const conv = (id, minute, extra) => ({ id, start: t0 + minute * 60000, end: t0 + minute * 60000 + 6000, duration: 6, approximate: false, title: 'Untitled conversation', transcribed: true, spans: [{ sessionId: 's1', offset: 0, duration: 6, start: t0 }], lines: [], ...extra });
  // Lifelog labels against the real clock, so use a date in the current year (no year suffix in the label).
  const year = new Date().getFullYear(), dueDate = `${year}-11-27`, dueLabel = fmt.dueDateLabel(dueDate);
  assert.match(dueLabel, /^\w{3}, Nov 27$/);
  const html = mod.exports.render({ audioReady: () => true, conversations: [
    conv('a', 1, { brief: true }), conv('b', 2, { brief: true }), conv('c', 3, { brief: true }),
    conv('d', 30, { title: 'Planning', duration: 120, spans: [{ sessionId: 's1', offset: 0, duration: 60, start: t0 }, { sessionId: 's1', offset: 70, duration: 50, start: t0 }], actionItems: [{ text: 'Send the deck', due: 'Friday', dueDate: dueDate }, { text: 'Book flights', due: 'next week' }] }),
  ] });
  assert.match(html, /3 short clips with no speech/);
  assert.equal(html.split('conversation-card').length - 1, 1, 'brief clips stay folded until expanded');
  assert.match(html, /· 1 part</); assert.doesNotMatch(html, /1 parts/);
  assert.ok(html.includes(`<em title="Friday"> · Due ${dueLabel}</em>`));
  assert.match(html, /<em> · next week<\/em>/);
});

// ---- Pendant health (src/health.ts, src/PendantHealth.tsx) ----
const health = load('src/health.ts');
const at = (d, h, m = 0) => new Date(2026, 10, d, h, m).getTime(); // local time, Nov 2026

test('restart reasons are plain words and only faults are flagged', () => {
  const names = ['power_on', 'brownout', 'watchdog', 'cpu_lock', 'soft', 'wakeup_from_system_off', 'pin'].map(s => health.resetReason(s));
  assert.deepEqual(names.map(r => r.label), ['Power on', 'Low-power reset (brownout)', 'Watchdog reset (firmware froze)', 'CPU lock', 'Soft reset', 'Wake from sleep', 'Pin reset']);
  assert.deepEqual(names.map(r => r.abnormal), [false, true, true, true, false, false, false]);
  assert.equal(health.resetReason(9).label, 'Unknown reason');
  assert.match(health.resetReason(9).detail, /code 9/);
  const list = health.restartList([
    { epochMs: null, uptimeMs: 50, pageIndex: 1, resetSource: 'power_on', sinceBootMs: 50, lastSinceBootMs: 90_000 },
    { epochMs: at(20, 12), pageIndex: 9, resetSource: 'brownout', bootMs: at(20, 11), sinceBootMs: 3_600_000, lastSinceBootMs: 7_200_000 },
    { epochMs: at(21, 12), pageIndex: 20, resetSource: 'soft', sinceBootMs: 60_000, lastSinceBootMs: 60_000 },
  ]);
  assert.deepEqual(list.map(r => [r.label, r.at, r.ranFor]), [['Soft reset', at(21, 12) - 60_000, 60_000], ['Low-power reset (brownout)', at(20, 11), 7_200_000], ['Power on', null, 90_000]], 'newest first; bootMs, else clock minus uptime, else unknown');
});

test('battery helpers say charge and charging state in plain words', () => {
  const samples = [{ epochMs: at(20, 9), soc: 98, state: 'discharging', usb: 'disconnected' }, { epochMs: at(20, 10), soc: 97.6, state: 'charging', usb: 'connected', temperature: 29, voltageMv: 3871 }, { epochMs: at(20, 11), soc: null, state: 'full' }];
  assert.equal(health.latestBattery(samples).soc, 97.6, 'the newest reading that has a level');
  assert.equal(health.latestBattery([]), null);
  assert.equal(health.chargeLevel(97.6), 98); assert.equal(health.chargeLevel(140), 100); assert.equal(health.chargeLevel(null), null);
  // A battery reading's 'discharging'/'disconnected' may just be omitted zero fields: never claimed as 'On battery'.
  assert.deepEqual(['charging', 'full', 'discharging'].map(state => health.chargingText({ state, usb: 'disconnected' })), ['Charging', 'Fully charged', null]);
  assert.equal(health.chargingText({ soc: 100, state: 'full', usb: 'disconnected' }, []), 'Fully charged', 'no USB report: never claims USB power');
  assert.equal(health.chargingText({ soc: 100, state: 'full', usb: 'connected' }), 'Charged · on USB power');
  assert.equal(health.chargingText({ state: 'discharging', usb: 'connected', soc: 80 }), 'Plugged in, not charging');
  assert.equal(health.chargingText({ state: 'discharging', usb: 'connected', soc: 100 }), 'Charged · on USB power');
  assert.equal(health.chargingText({ state: 7 }), null);
  assert.equal(health.chargingText(null), null);
  // The UsbStatus report (chunk 7) decides: the field case was 100% at 9:31 with USB power reported at 9:26.
  const reading = { epochMs: at(20, 9, 31), soc: 100, state: 'discharging', usb: 'disconnected' };
  assert.equal(health.chargingText(reading, [{ epochMs: at(20, 9, 26), state: 'connected' }]), 'Charged · on USB power');
  assert.equal(health.chargingText({ ...reading, soc: 60 }, [{ epochMs: at(20, 9, 26), state: 'connected' }]), 'Plugged in, not charging');
  assert.equal(health.chargingText(reading, [{ epochMs: at(20, 9, 26), state: 'connected' }, { epochMs: at(20, 9, 28), state: 'disconnected' }]), 'On battery', 'unplugged after');
  assert.equal(health.chargingText({ ...reading, usb: 'connected' }, [{ epochMs: at(20, 9, 40), state: 'disconnected' }]), 'On battery', 'a newer USB report wins over the battery reading');
  assert.equal(health.chargingText({ state: 'full' }, [{ epochMs: 1, state: 'disconnected' }]), 'Fully charged');
  // A USB report much older than the reading says nothing about the reading (UsbStatus may come only on changes,
  // and the change after it may not have been copied): no 'On battery' or 'plugged in' from it.
  assert.equal(health.chargingText({ state: 'discharging', epochMs: at(20, 12), soc: 100 }, [{ epochMs: at(18, 9), state: 'disconnected' }]), null);
  assert.equal(health.chargingText({ state: 'discharging', epochMs: at(20, 12), soc: 60 }, [{ epochMs: at(18, 9), state: 'connected' }]), null);
  assert.equal(health.chargingText({ state: 'full', epochMs: at(20, 12), soc: 100 }, [{ epochMs: at(18, 9), state: 'connected' }]), 'Fully charged');
  assert.equal(health.chargingText({ state: 'discharging', epochMs: at(20, 12), soc: 70 }, [{ epochMs: at(20, 11, 30), state: 'disconnected' }]), 'On battery', 'a recent report still decides');
  assert.equal(health.temperatureText(29), '29 °C'); assert.equal(health.temperatureText(290), null, 'an implausible unit is not shown as Celsius');
  assert.equal(health.temperatureWarning({}), null);
  assert.match(health.temperatureWarning({ overTemperature: true }), /too hot/);
  assert.match(health.temperatureWarning({ underTemperature: true }), /too cold/);
  assert.equal(health.voltageText(3871), '3.87 V');
});

test('the battery chart scales charge to the plot and breaks at gaps', () => {
  const end = at(26, 12);
  const samples = [
    { epochMs: end - 9 * 86_400_000, soc: 10 }, // older than the 7-day window
    { epochMs: end - 3 * 3_600_000, soc: 100 }, { epochMs: end - 2 * 3_600_000, soc: 50 },
    { epochMs: null, soc: 5 }, // unclocked: never placed
    { epochMs: end - 10 * 60_000, soc: 30 }, { epochMs: end, soc: 0 },
    { epochMs: end - 5, soc: null },
  ];
  const c = health.batteryChart(samples, { width: 136, height: 130, gapMs: 3_600_000, pad: { left: 36, right: 0, top: 10, bottom: 20 } });
  assert.equal(c.points, 4);
  assert.equal(c.endMs, end); assert.equal(c.startMs, end - 7 * 86_400_000);
  assert.equal(c.paths.length, 2, 'the 110-minute gap splits the line');
  const ys = c.paths.join(' ').match(/,(\d+(?:\.\d+)?)/g).map(v => Number(v.slice(1)));
  assert.deepEqual(ys, [10, 60, 80, 110], '100% at the top, 0% at the bottom of the plot');
  const xs = c.paths.join(' ').match(/[ML](\d+(?:\.\d+)?)/g).map(v => Number(v.slice(1)));
  assert.equal(xs.at(-1), 136); assert.ok(xs.every(x => x >= 36 && x <= 136));
  assert.deepEqual(c.yTicks.map(t => [t.label, t.y]), [['100%', 10], ['50%', 60], ['0%', 110]]);
  assert.equal(c.xTicks.length, 7, 'one tick per local midnight in the window');
  assert.equal(health.batteryChart([{ epochMs: null, soc: 50 }]), null);
  assert.equal(health.batteryChart([{ epochMs: end, soc: 40 }]).dots.length, 1, 'a lone reading is a dot');
});

test('the recording timeline holds each status until the next, never past the hold limit', () => {
  const key = health.dayKey(at(20, 12));
  assert.deepEqual(health.dayBounds(key), [at(20, 0), at(21, 0)]);
  const samples = [
    { epochMs: at(19, 23, 55), state: 'recording' }, // carries into the day
    { epochMs: at(20, 0, 5), state: 'recording' },
    { epochMs: at(20, 0, 10), state: 'listening' },
    { epochMs: at(20, 9, 0), state: 'not_recording' }, // then nothing for hours
    { epochMs: null, state: 'recording' },
    { epochMs: at(20, 23, 50), state: 'listening' },
  ];
  const t = health.recordingTimeline(samples, key, { holdMs: 15 * 60_000, now: at(25, 0) });
  assert.deepEqual(t.segments.map(s => [s.state, (s.start - at(20, 0)) / 60_000, (s.end - at(20, 0)) / 60_000]), [
    ['recording', 0, 10], ['listening', 10, 25], ['not_recording', 540, 555], ['listening', 1430, 1440],
  ], 'merged runs, clipped to the day, gaps left blank');
  assert.equal(t.totals.recording, 10 * 60_000);
  assert.equal(t.segments[1].label, 'Listening for speech');
  const today = health.recordingTimeline([{ epochMs: at(20, 9, 0), state: 'recording' }], key, { now: at(20, 9, 5) });
  assert.equal(today.segments[0].end, at(20, 9, 5), 'never drawn past now');
  assert.deepEqual(health.daysWithData(samples), [health.dayKey(at(20, 1)), health.dayKey(at(19, 23))]);
  assert.deepEqual(health.segmentStyle({ start: at(20, 6), end: at(20, 12) }, at(20, 0), at(21, 0)), { left: '25%', width: '25%' });
  assert.equal(health.recordingLabel('not_recording'), 'Not recording'); assert.equal(health.recordingLabel(5), 'Unknown');
});

test('log levels come from the firmware token and lines split into parts', () => {
  assert.equal(health.parseLogLevel('[01:06:30.646,636] <inf> storage: Session num:169 started with err:0'), 'info');
  assert.equal(health.parseLogLevel('[00:00:01.000,000] <err> ble: failed'), 'error');
  assert.equal(health.parseLogLevel('<wrn> x'), 'warning'); assert.equal(health.parseLogLevel('<dbg> x'), 'debug');
  assert.equal(health.parseLogLevel('no token'), null);
  assert.equal(health.parseLogLevel('<inf> x', 'error'), 'error', 'the level the worker sent wins');
  assert.deepEqual(health.splitLogLine('[01:06:30.646,636] <inf> storage: Session num:169 started with err:0'), { uptime: '01:06:30', module: 'storage', message: 'Session num:169 started with err:0' });
  assert.deepEqual(health.splitLogLine('*** Booting Zephyr OS ***'), { uptime: null, module: null, message: '*** Booting Zephyr OS ***' });
  assert.deepEqual(health.LEVEL_FILTERS.map(f => f.value), ['', 'info', 'warning', 'error'], 'only levels the worker accepts, and no debug filter that would differ from All lines only by hiding unlevelled lines');
  assert.ok(health.LEVEL_FILTERS.every(f => !/debug|\binfo\b/i.test(f.label)), 'plain words in the level menu');
  assert.deepEqual(Object.values(health.LEVEL_BADGES).map(b => b.label), ['Error', 'Warning', 'Info', 'Debug']);
});

test('the support excerpt is bounded, oldest first and hides addresses again', () => {
  const lines = Array.from({ length: 400 }, (_, i) => ({ id: 400 - i, epochMs: at(20, 12) - i * 1000, level: 'info', line: `[00:00:${String(i % 60).padStart(2, '0')}.000,000] <inf> ble: line ${399 - i}` }));
  lines[0] = { id: 400, epochMs: null, line: '<wrn> ble: peer AA:BB:CC:DD:EE:FF and 0xa1b2c3d4e5f6 key 00112233445566778899aabbccddeeff\nsecond' };
  const text = health.supportExcerpt(lines, { now: at(20, 13) });
  const body = text.split('\n').slice(3);
  assert.equal(body.length, 300, 'the newest 300 lines');
  assert.match(text, /^Pendant firmware log excerpt: newest 300 lines/);
  assert.match(body[0], /line 100$/, 'oldest of the excerpt first');
  assert.equal(body.at(-1), 'clock not set <wrn> ble: peer [address] and [address] key [hex] second');
  assert.doesNotMatch(text, /AA:BB|a1b2c3|00112233/i);
  // Same separated/dotted forms as the worker (LOG_HEXDUMP, Cisco), without touching words or timestamps.
  assert.equal(health.redactAddresses('<dbg> hci: ff ee dd cc bb aa'), '<dbg> hci: [hex]');
  assert.equal(health.redactAddresses('peer ff.ee.dd.cc.bb.aa ok'), 'peer [address] ok');
  assert.equal(health.redactAddresses('peer ff_ee_dd_cc_bb_aa'), 'peer [address]');
  assert.equal(health.redactAddresses('key 00_11_22_33_44_55_66_77'), 'key [hex]');
  assert.equal(health.redactAddresses('cisco aabb.ccdd.eeff (random)'), 'cisco [address] (random)');
  assert.equal(health.redactAddresses('data 01 02 03 04 05 06 07 08  09 0a 0b 0c'), 'data [hex]', 'LOG_HEXDUMP double space between 8-byte groups');
  for (const kept of ['[01:06:30.646,636] <inf> scheduler_ble: Recording while charging', 'be ad be fed cafe face', 'ab cd ef 12 34', 'at 12:34:56 on 2026.11.26', 'fw 1.10.2 ok', 'a deed added to bead'])
    assert.equal(health.redactAddresses(kept), kept, kept);
  const small = health.supportExcerpt(lines, { maxChars: 1000, now: at(20, 13) });
  assert.ok(small.length <= 1000);
  assert.match(small, new RegExp(`newest ${small.split('\n').length - 3} lines`), 'the header counts what was kept');
});

test('health times and durations read naturally', () => {
  const now = at(26, 15);
  assert.match(health.readingTime(at(26, 9, 4), now), /^Today, /);
  assert.match(health.readingTime(at(25, 9, 4), now), /^Yesterday, /);
  assert.match(health.readingTime(at(20, 9, 4), now), /^Nov 20, /);
  assert.equal(health.readingTime(null, now), 'Time unknown');
  assert.equal(health.dayTitle(health.dayKey(now), now), 'Today');
  assert.deepEqual([30_000, 40 * 60_000, 312 * 60_000, 5 * 86_400_000].map(ms => health.durationText(ms)), ['under a minute', '40 min', '5 hr 12 min', '5 days']);
  assert.equal(health.durationText(0), '', 'nothing, not "under a minute"');
});

test('pendant health cards render plain-language states', () => {
  const out = esbuild.buildSync({ stdin: { contents: "import { createElement } from 'react'; import { renderToStaticMarkup } from 'react-dom/server'; import * as H from './src/PendantHealth'; export const render = (name, props) => renderToStaticMarkup(createElement(H[name], props));", resolveDir: root, loader: 'tsx' }, bundle: true, write: false, format: 'cjs', platform: 'node', jsx: 'automatic', loader: { '.css': 'empty' }, logLevel: 'silent' });
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', out.outputFiles[0].text)(mod, mod.exports, require);
  const { render } = mod.exports;
  const now = Date.now();
  const battery = render('BatteryCard', { samples: [{ epochMs: now - 3_600_000, soc: 70, state: 'discharging' }, { epochMs: now, soc: 63, state: 'charging', usb: 'connected', temperature: 29, overTemperature: true }] });
  assert.match(battery, />63%</); assert.match(battery, /Charging/); assert.match(battery, /too hot/); assert.match(battery, /<svg/);
  const full = [{ epochMs: now, soc: 100, state: 'discharging', usb: 'disconnected' }];
  assert.doesNotMatch(render('BatteryCard', { samples: full }), /On battery/, 'no USB report: nothing guessed');
  assert.match(render('BatteryCard', { samples: full, usb: [{ epochMs: now - 300_000, state: 'connected' }] }), /Charged · on USB power/);
  assert.match(render('PendantHealth', { backfill: { scanned: 12, total: 80, paused: false } }), /Reading older pendant reports… 12 of 80/);
  assert.match(render('PendantHealth', { backfill: { scanned: 12, total: 80, paused: true } }), /12 of 80 read so far; the rest are read when the current copy or check finishes/);
  assert.doesNotMatch(render('PendantHealth', {}), /older pendant reports/);
  assert.doesNotMatch(battery, /\bsoc\b/i, 'no firmware jargon');
  assert.match(render('BatteryCard', { samples: [] }), /No battery readings yet/);
  const restarts = render('RestartsCard', { resets: [{ epochMs: now, resetSource: 'watchdog', bootMs: now - 60_000 }, { epochMs: now - 1e6, resetSource: 'power_on', bootMs: now - 2e6 }] });
  assert.match(restarts, /Watchdog reset \(firmware froze\)/); assert.match(restarts, /1 UNEXPECTED/); assert.match(restarts, /class="abnormal"/);
  const recording = render('RecordingCard', { samples: [{ epochMs: now - 60_000, state: 'listening' }] });
  assert.match(recording, /timeline-seg listening/);
  assert.match(render('RecordingCard', { samples: [] }), /why there is no audio/);
  assert.match(render('PendantHealth', {}), /Reading pendant health/);
  const none = { series: { battery: [], resets: [], recording: [] }, logs: { lines: [], total: 0, nextCursor: null }, counts: { logs: 0, pages: 0, battery: 0 } };
  assert.match(render('PendantHealth', { initial: none }), /Sync your pendant to see its health/);
  const some = render('PendantHealth', { initial: { ...none, counts: { ...none.counts, logs: 3 } } });
  assert.doesNotMatch(some, /Sync your pendant to see its health/); assert.match(some, /Firmware log/); assert.match(some, /Bluetooth addresses and long codes are hidden/); assert.doesNotMatch(some, /share a copy safely/, 'no blanket safety promise: only address-like text is hidden');
});

test('the health page is reachable from the sidebar and the Device page', () => {
  const app = require('node:fs').readFileSync(path.join(root, 'src/App.tsx'), 'utf8');
  assert.match(app, /\{ id: 'device', label: 'Device', icon: Radio \}, \{ id: 'health', label: 'Pendant health', icon: HeartPulse \}/);
  assert.match(app, /onClick=\{\(\) => setPage\('health'\)\}>View pendant health/);
  assert.match(app, /page === 'health' && <PendantHealth bridge=\{bridge\}/);
});

// ---- Pendant health review fixes ----
function healthRender() {
  const out = esbuild.buildSync({ stdin: { contents: "import { createElement } from 'react'; import { renderToStaticMarkup } from 'react-dom/server'; import * as H from './src/PendantHealth'; export const render = (name, props) => renderToStaticMarkup(createElement(H[name], props));", resolveDir: root, loader: 'tsx' }, bundle: true, write: false, format: 'cjs', platform: 'node', jsx: 'automatic', loader: { '.css': 'empty' }, logLevel: 'silent' });
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', out.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports.render;
}

test('the newest day label on the battery chart is never clipped at the right edge', () => {
  const end = at(26, 4); // a morning sync: the last midnight is close to the right edge
  const c = health.batteryChart([{ epochMs: end - 2 * 86_400_000, soc: 90 }, { epochMs: end, soc: 60 }], { width: 640, height: 170 });
  const last = c.xTicks.at(-1);
  assert.ok(last.x > 600, 'the probe puts the last midnight near the edge');
  assert.equal(last.anchor, 'end', 'drawn to the left of its tick');
  assert.equal(c.xTicks[0].anchor, 'start');
  const render = healthRender();
  const html = render('BatteryCard', { samples: [{ epochMs: end - 2 * 86_400_000, soc: 90 }, { epochMs: end, soc: 60 }] });
  assert.match(html, new RegExp(`<text x="${last.x - 3}" y="[\\d.]+" text-anchor="end">`), 'the label ends left of the tick');
});

test('Copy for support reports the lines really copied and tells read failures from clipboard failures', async () => {
  const long = Array.from({ length: 300 }, (_, i) => ({ id: 300 - i, epochMs: at(20, 12) - i * 1000, line: `<inf> ble: ${'x'.repeat(280)} ${i}` }));
  const built = health.buildSupportExcerpt(long, { now: at(20, 13) });
  assert.ok(built.count < 300, 'the character bound stops it early');
  assert.match(built.text, new RegExp(`^Pendant firmware log excerpt: newest ${built.count} lines`));
  let copied = '';
  const ok = await health.copySupportExcerpt(async () => ({ logs: { lines: long } }), async text => { copied = text; });
  assert.equal(ok, `Copied the newest ${built.count} lines.`);
  assert.match(copied, new RegExp(`newest ${built.count} lines`));
  const busy = await health.copySupportExcerpt(async () => { throw new Error('The local runtime is not ready.'); }, async () => {});
  assert.match(busy, /could not be read just now\. Try again/); assert.doesNotMatch(busy, /clipboard/);
  assert.match(await health.copySupportExcerpt(async () => ({ logs: { lines: long } }), async () => { throw new Error('denied'); }), /could not be copied/);
  assert.match(await health.copySupportExcerpt(async () => ({ logs: { lines: [] } }), async () => {}), /no firmware log lines to copy/);
});

test('health cards explain clock and missing-level cases honestly', () => {
  const render = healthRender();
  const unclocked = render('RecordingCard', { samples: [{ epochMs: null, uptimeMs: 100, state: 'recording' }] });
  assert.doesNotMatch(unclocked, /No recording status yet/); assert.match(unclocked, /clock was not set/);
  const noLevel = render('BatteryCard', { samples: [{ epochMs: Date.now(), soc: null, state: 'charging' }] });
  assert.doesNotMatch(noLevel, /clock was not set/); assert.match(noLevel, /did not include a charge level/);
  assert.match(render('BatteryCard', { samples: [{ epochMs: null, soc: 40 }] }), /clock was not set/);
  const quick = render('RestartsCard', { resets: [{ epochMs: null, resetSource: 'power_on', lastSinceBootMs: 5000 }] });
  assert.doesNotMatch(quick, /at least under a minute/); assert.match(quick, /ran at least 5 sec/);
  assert.equal(health.ranForText(90 * 60_000), 'ran at least 1 hr 30 min'); assert.equal(health.ranForText(0), '');
});

test('restarts the app cannot explain are not counted as normal', () => {
  const list = health.restartList([{ epochMs: at(20, 9), resetSource: 9 }, { epochMs: at(20, 10), resetSource: 'power_on' }]);
  assert.deepEqual(list.map(r => r.unknown), [false, true]);
  assert.deepEqual(health.restartBadge(list), { label: '1 UNEXPLAINED', tone: 'amber' });
  assert.deepEqual(health.restartBadge(health.restartList([{ epochMs: 1, resetSource: 'brownout' }, { epochMs: 2, resetSource: 9 }])).label, '1 UNEXPECTED');
  assert.deepEqual(health.restartBadge(health.restartList([{ epochMs: 1, resetSource: 'power_on' }])), { label: 'ALL NORMAL', tone: 'mint' });
  assert.equal(health.restartBadge([]), null);
  const html = healthRender()('RestartsCard', { resets: [{ epochMs: Date.now(), resetSource: 7 }, { epochMs: Date.now(), resetSource: 'power_on' }] });
  assert.doesNotMatch(html, /ALL NORMAL/); assert.match(html, /1 UNEXPLAINED/); assert.match(html, /<p>[^<]*code 7/, 'the explanation is shown, not only in a hover title');
});

test('the recording timeline shows saved audio where status reports are sparse', () => {
  const key = health.dayKey(at(20, 12));
  const samples = [{ epochMs: at(20, 9), state: 'recording' }, { epochMs: at(20, 11), state: 'recording' }];
  const conversations = [
    { spans: [{ sessionId: 'a', offset: 0, start: at(20, 9), duration: 2 * 3600 }] },
    { imported: true, spans: [{ sessionId: 'h', offset: 0, start: at(20, 14), duration: 600 }] }, // Limitless history: not this pendant's audio here
    { spans: [{ sessionId: 'b', offset: 0, start: at(20, 10, 30), duration: 3600 }, { sessionId: 'c', start: at(20, 23, 50), duration: 600 }] },
  ];
  const audio = health.audioSpans(conversations);
  assert.equal(audio.length, 3);
  const t = health.recordingTimeline(samples, key, { now: at(25, 0), audio });
  assert.deepEqual(t.audio.map(s => [(s.start - at(20, 0)) / 60_000, (s.end - at(20, 0)) / 60_000]), [[540, 690], [1430, 1440]], 'merged and clipped to the day');
  assert.equal(t.audioTotal, 160 * 60_000);
  assert.deepEqual(health.timelineDays([], [{ start: at(20, 23, 50), end: at(21, 0, 10) }]), [health.dayKey(at(21, 1)), key], 'a span past midnight shows on both days');
  const render = healthRender();
  const html = render('RecordingCard', { samples, audio, now: at(25, 0) });
  assert.match(html, /timeline-seg audio/); assert.match(html, /Audio saved/);
  assert.doesNotMatch(html, /off or out of battery/, 'a stretch without a status report is not blamed on the pendant being off');
  assert.match(render('RecordingCard', { samples: [], audio }), /Audio saved/, 'days with audio but no status still show');
  const app = require('node:fs').readFileSync(path.join(root, 'src/App.tsx'), 'utf8');
  assert.match(app, /<PendantHealth bridge=\{bridge\} audio=\{audioSpans\(state\.conversations\)\}/);
});

test('the timeline legend covers every drawn state and hours follow the user clock format', () => {
  const key = health.dayKey(at(20, 12));
  const html = healthRender()('RecordingCard', { samples: [{ epochMs: at(20, 9), state: 'mystery' }], now: at(25, 0) });
  assert.match(html, /timeline-seg unknown/); assert.match(html, /swatch unknown/);
  assert.equal(health.hourLabel(18), new Date(2000, 0, 1, 18).toLocaleTimeString([], { hour: 'numeric' }));
  assert.equal(health.hourLabel(24), health.hourLabel(0));
  assert.ok(html.includes(`>${health.hourLabel(6)}<`));
  assert.ok(key);
});

test('backfill progress refreshes the health charts but never resets the loaded log pages', () => {
  const { healthRevisions } = load('src/PendantHealth.tsx');
  const a = healthRevisions('r', 0, { scanned: 5, total: 80, paused: false });
  const b = healthRevisions('r', 0, { scanned: 40, total: 80, paused: true });
  assert.notEqual(a.series, b.series, 'charts follow the backfill');
  assert.equal(a.logs, b.logs, 'Show older lines pages survive backfill progress');
  assert.notEqual(healthRevisions('r', 0, null).logs, a.logs, 'one refresh when the backfill ends');
  assert.notEqual(healthRevisions('r', 1, null).logs, healthRevisions('r', 0, null).logs, 'Refresh still reloads the log');
  const app = require('node:fs').readFileSync(path.join(root, 'src/App.tsx'), 'utf8');
  assert.doesNotMatch(app, /revision=\{`[^`]*backfillRevision/, 'App passes backfill progress separately, not inside revision');
});

test('date range: inclusive days, open sides, reversed pairs and labels', () => {
  const { inRange, normalRange, boundedRange, rangeDays, rangeLabel, NO_RANGE } = load('src/DateRange.tsx');
  // no range shows everything
  assert.equal(normalRange(NO_RANGE), null);
  assert.equal(inRange('2026-12-14', NO_RANGE), true);
  // both ends included
  const r = { from: '2026-12-01', to: '2026-12-14' };
  assert.equal(inRange('2026-12-01', r), true);
  assert.equal(inRange('2026-12-14', r), true);
  assert.equal(inRange('2026-11-30', r), false);
  assert.equal(inRange('2026-12-15', r), false);
  // a reversed pair is swapped, not empty
  assert.deepEqual(normalRange({ from: '2026-12-14', to: '2026-12-01' }), r);
  assert.equal(inRange('2026-12-05', { from: '2026-12-14', to: '2026-12-01' }), true);
  // one side open
  assert.equal(inRange('2030-01-01', { from: '2026-12-01', to: '' }), true);
  assert.equal(inRange('2026-11-30', { from: '2026-12-01', to: '' }), false);
  assert.equal(inRange('2020-01-01', { from: '', to: '2026-12-01' }), true);
  // an open side is closed 90 days out for lists that cannot run forever
  assert.deepEqual(boundedRange({ from: '2026-12-01', to: '' }), { from: '2026-12-01', to: '2027-03-01' });
  assert.deepEqual(boundedRange({ from: '', to: '2026-12-01' }), { from: '2026-09-02', to: '2026-12-01' });
  // every day in order across a month and year end, capped
  const days = rangeDays({ from: '2026-12-30', to: '2027-01-02' });
  assert.deepEqual(days, ['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02']);
  assert.equal(rangeDays({ from: '2026-01-01', to: '2030-01-01' }, 10).length, 10);
  assert.deepEqual(rangeDays({ from: '2026-12-01', to: '' }), []);
  // labels say what is filtered
  assert.equal(rangeLabel(NO_RANGE), '');
  assert.match(rangeLabel({ from: '2026-12-01', to: '' }), /^From /);
  assert.match(rangeLabel({ from: '', to: '2026-12-01' }), /^Until /);
  assert.match(rangeLabel(r), /2026$/);
});

test('guest addresses typed in the meeting editor are split, trimmed, lower-cased and de-duplicated', () => {
  const { parseGuests } = load('src/EventEditor.tsx');
  assert.deepEqual(parseGuests(' Ann@Example.com, bo@example.com;\ncy@example.com  ann@example.com,, '), ['ann@example.com', 'bo@example.com', 'cy@example.com']);
  assert.deepEqual(parseGuests('   '), []);
});

test('meeting rows sum up guest replies, leaving yourself out', () => {
  const { replySummary } = load('src/calendarShared.ts');
  const g = (response, self = false) => ({ email: Math.random() + '@x.y', name: '', response, self, organizer: false });
  assert.equal(replySummary([g('accepted', true), g('accepted'), g('accepted'), g('none'), g('declined')]), '2 going · 1 not going · 1 no reply');
  assert.equal(replySummary([g('tentative')]), '1 maybe');
  assert.equal(replySummary([g('accepted', true)]), '');
  assert.equal(replySummary(undefined), '');
});
