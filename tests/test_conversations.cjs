'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { recordedTimes, wallTime, buildConversations, gapMinutes, deriveTitle, compareKeep } = require('../electron/conversations.cjs');
const { upsertPart } = require('../electron/refinements.cjs');

const T0 = Date.UTC(2026, 10, 25, 14, 0, 0); // 2026-11-25 14:00:00 UTC
const min = n => n * 60000;
let next = 0;
const uid = () => `00000000-0000-4000-8000-${String(++next).padStart(12, '0')}`;

function part({ duration, timeline, segments = [], id = uid(), createdAt = new Date(T0).toISOString() }) {
  const s = { id, title: 'Pendant copy', createdAt, source: 'pendant', status: 'ready', duration, segments, userEdited: false, captureMode: 'stored' };
  if (timeline) Object.assign(s, { timeline, recordedStart: timeline[0][1], recordedEnd: timeline.at(-1)[1] + Math.round((duration - timeline.at(-1)[0]) * 1000) });
  return s;
}

test('recordedTimes accepts well-formed timelines and rejects bad ones', () => {
  const good = { recordedStart: T0, recordedEnd: T0 + 5000, timeline: [[0, T0], [3, T0 + 4000]] };
  assert.deepEqual(recordedTimes(good), good);
  assert.equal(recordedTimes({ ...good, recordedStart: 5 }), null, 'unset pendant clock');
  assert.equal(recordedTimes({ ...good, timeline: [[3, T0], [1, T0]] }), null, 'offsets must not go backwards');
  assert.equal(recordedTimes({ ...good, timeline: [[0, T0 + 1]] }), null, 'first anchor must match start');
  assert.equal(recordedTimes({ ...good, recordedEnd: T0 - 1 }), null);
  assert.equal(recordedTimes({}), null);
});

test('wallTime follows the anchor that covers each offset', () => {
  const timeline = [[0, T0], [120, T0 + min(45)]];
  assert.equal(wallTime(timeline, 0), T0);
  assert.equal(wallTime(timeline, 60.5), T0 + 60500);
  assert.equal(wallTime(timeline, 120), T0 + min(45));
  assert.equal(wallTime(timeline, 150), T0 + min(45) + 30000);
});

test('one part holding two recordings far apart becomes two conversations', () => {
  const s = part({
    duration: 300,
    timeline: [[0, T0], [120, T0 + min(45)]],
    segments: [{ start: 1, end: 4, text: 'Morning planning for the bank documents.' }, { start: 130, end: 133, text: 'Lunch order, two salads please.' }],
  });
  const conversations = buildConversations([s], {});
  assert.equal(conversations.length, 2);
  const [later, earlier] = conversations; // newest first
  assert.equal(earlier.start, T0);
  assert.equal(earlier.lines[0].at, T0 + 1000);
  assert.equal(earlier.title, 'Morning planning for the bank documents');
  assert.equal(later.start, T0 + min(45));
  assert.equal(later.lines[0].at, T0 + min(45) + 10000);
  assert.deepEqual(later.spans, [{ sessionId: s.id, offset: 120, duration: 180, start: T0 + min(45) }]);
});

test('consecutive parts of one conversation are stitched across the part boundary', () => {
  const a = part({ duration: 300, timeline: [[0, T0]], segments: [{ start: 298, end: 300, text: 'So the plan is' }] });
  const b = part({ duration: 120, timeline: [[0, T0 + 300500]], segments: [{ start: 0, end: 2, text: 'to call them tomorrow.' }] });
  const conversations = buildConversations([b, a], {});
  assert.equal(conversations.length, 1);
  const [c] = conversations;
  assert.equal(c.spans.length, 2);
  assert.deepEqual(c.lines.map(line => line.text), ['So the plan is', 'to call them tomorrow.']);
  assert.equal(c.duration, 420);
  assert.equal(c.id, `c_${a.id}_0`);
});

test('the gap setting decides where a conversation ends', () => {
  const a = part({ duration: 60, timeline: [[0, T0]] });
  const b = part({ duration: 60, timeline: [[0, T0 + 60000 + min(4)]] });
  assert.equal(buildConversations([a, b], { conversationGapMinutes: 3 }).length, 2);
  assert.equal(buildConversations([a, b], { conversationGapMinutes: 5 }).length, 1);
  assert.equal(gapMinutes({ conversationGapMinutes: 7 }), 3, 'unsupported values fall back to the default');
});

test('room sound between two talks no longer joins them: a quiet stretch longer than the gap splits (2026-12-08)', () => {
  // One part of continuous audio (the pendant kept recording background sound): a test recording,
  // 5 minutes of nobody speaking (the speech model heard only "thank you" and a sound tag), then a chat.
  const s = part({
    duration: 900,
    timeline: [[0, T0]],
    segments: [
      { start: 10, end: 20, text: 'Testing the pendant, one two three.' },
      { start: 60, end: 62, text: 'Okay that should do it.' },
      { start: 150, end: 151, text: 'Thank you.' },
      { start: 200, end: 202, text: '[music]' },
      { start: 362, end: 366, text: 'Did you finish your homework?' },
      { start: 370, end: 372, text: 'Almost, just the maths left.' },
    ],
  });
  const all = buildConversations([s], { conversationGapMinutes: 3 });
  const talk = all.filter(c => !c.noSpeech);
  assert.equal(talk.length, 2, 'the test recording and the chat are separate');
  const [chat, testing] = talk; // newest first
  assert.equal(testing.title, 'Testing the pendant, one two three');
  assert.equal(testing.id, `c_${s.id}_0`, 'the first conversation keeps its id, so its edits and categories stay');
  assert.deepEqual(testing.lines.map(l => l.text), ['Testing the pendant, one two three.', 'Okay that should do it.']);
  assert.deepEqual(chat.lines.map(l => l.text), ['Did you finish your homework?', 'Almost, just the maths left.']);
  assert.equal(chat.lines[0].at, T0 + 362000);
  assert.ok(chat.start <= T0 + 362000 && chat.start >= T0 + 359000, 'the chat starts just before its first words');
  const quiet = all.filter(c => c.noSpeech);
  assert.equal(quiet.length, 1, 'the quiet stretch between them is a no-speech capture, hidden in Captures');
  assert.ok(quiet[0].lines.every(l => /thank you|music/i.test(l.text)));
  const seconds = all.reduce((t, c) => t + c.duration, 0);
  assert.ok(Math.abs(seconds - 900) < 0.01, 'no audio is lost or counted twice');
  for (const c of all) for (const sp of c.spans) assert.ok(sp.offset >= 0 && sp.offset + sp.duration <= 900 + 1e-9);
  // the same pause under a 5-minute gap setting stays one conversation
  assert.equal(buildConversations([s], { conversationGapMinutes: 5 }).length, 1);
});

test('after a split, editing a line keeps the quiet stretch hidden and an old title lands on one conversation only', () => {
  const { applyEdits } = require('../electron/conversation_edits.cjs');
  const s = part({
    duration: 900,
    timeline: [[0, T0]],
    segments: [
      { start: 10, end: 14, text: 'Testing the pendant again.' },
      { start: 200, end: 201, text: 'Thank you.' },
      { start: 600, end: 604, text: 'Dinner is ready, come downstairs.' },
    ],
  });
  s.userEdited = true; // the owner fixed a word in one line
  const built = buildConversations([s], { conversationGapMinutes: 3 });
  // a title the owner gave before the split, under an id that no longer exists
  const edits = { [`c_${s.id}_999`]: { firstSessionId: s.id, title: 'My test' } };
  const list = applyEdits(built, edits, [s]);
  const quiet = list.filter(c => c.quiet);
  assert.equal(quiet.length, 1);
  assert.equal(quiet[0].noSpeech, true, 'still no speech');
  assert.notEqual(quiet[0].edited, true, 'so Captures keeps it hidden');
  assert.deepEqual(list.filter(c => c.title === 'My test').map(c => c.start), [T0], 'the old title goes to the earliest talk only');
  assert.equal(list.filter(c => !c.quiet).every(c => c.edited === true), true);
});

test('a group is not split while one of its parts still waits for its transcript', () => {
  const a = part({ duration: 300, timeline: [[0, T0]], segments: [{ start: 5, end: 8, text: 'First part has words.' }] });
  const b = part({ duration: 600, timeline: [[0, T0 + 300500]] }); // not transcribed yet: no segments
  assert.equal(buildConversations([a, b], { conversationGapMinutes: 3 }).length, 1);
  b.segments = [{ start: 500, end: 503, text: 'Much later, someone else talks.' }];
  assert.equal(buildConversations([a, b], { conversationGapMinutes: 3 }).filter(c => !c.noSpeech).length, 2);
});

test('a pause in speech shorter than the gap keeps one conversation', () => {
  const s = part({ duration: 300, timeline: [[0, T0]], segments: [{ start: 5, end: 8, text: 'Let me think about it.' }, { start: 150, end: 153, text: 'Right, here is what we do.' }] });
  const conversations = buildConversations([s], { conversationGapMinutes: 3 });
  assert.equal(conversations.length, 1);
  assert.equal(conversations[0].lines.length, 2);
});

test('untimed audio stays separate and keeps an imported title', () => {
  const imported = { ...part({ duration: 30 }), source: 'import', title: 'Board meeting.m4a', captureMode: undefined };
  const legacy = part({ duration: 300, segments: [{ start: 0, end: 2, text: 'Hello there, how are you' }] });
  const timed = part({ duration: 60, timeline: [[0, T0 + 1000]] });
  const conversations = buildConversations([imported, legacy, timed], {});
  assert.equal(conversations.length, 3);
  const importedConversation = conversations.find(c => c.spans[0].sessionId === imported.id);
  assert.equal(importedConversation.approximate, true);
  assert.equal(importedConversation.title, 'Board meeting.m4a');
  assert.equal(conversations.find(c => c.spans[0].sessionId === legacy.id).title, 'Hello there, how are you');
  assert.equal(conversations.find(c => c.spans[0].sessionId === timed.id).title, 'Untitled conversation');
});

test('evidence, empty and zero-length records never become conversations', () => {
  const sessions = [
    { ...part({ duration: 0 }) },
    { ...part({ duration: 10 }), evidenceOnly: true },
    { ...part({ duration: 10 }), status: 'error' },
  ];
  assert.deepEqual(buildConversations(sessions, {}), []);
});

test('deriveTitle shortens long first sentences at a word boundary', () => {
  assert.equal(deriveTitle([]), '');
  assert.equal(deriveTitle([{ text: 'Hi.' }, { text: 'We need to move the books before Friday. Then lunch.' }]), 'We need to move the books before Friday');
  const long = deriveTitle([{ text: 'This is a very long opening sentence that keeps going well past the sixty character title limit for cards' }]);
  assert.ok(long.endsWith('…') && long.length <= 61, long);
});

test('upsertPart stores timelines and never erases them with an untimed update', () => {
  const rootId = uid();
  const library = { sessions: [{ id: rootId, title: 'Copy', createdAt: new Date(T0).toISOString(), source: 'pendant', segments: [], userEdited: false }], tombstones: [] };
  const timed = { sessionId: rootId, partIndex: 1, duration: 10, bytes: 1000, audioFormat: 'wav', recordedStart: T0, recordedEnd: T0 + 10000, timeline: [[0, T0]] };
  const s = upsertPart(library, rootId, timed);
  assert.deepEqual(s.timeline, [[0, T0]]);
  assert.equal(s.recordedStart, T0);
  upsertPart(library, rootId, { ...timed, recordedStart: undefined, recordedEnd: undefined, timeline: undefined });
  assert.deepEqual(library.sessions[0].timeline, [[0, T0]]);
  upsertPart(library, rootId, { ...timed, timeline: [[0, 12]] });
  assert.deepEqual(library.sessions[0].timeline, [[0, T0]], 'malformed timelines are ignored');
});

test('repeated copies of the same pendant audio appear once, keeping the transcribed copy', () => {
  const timeline = [[0, T0 + min(600)]];
  const bare = part({ duration: 300, timeline, createdAt: new Date(T0).toISOString() });
  const transcribed = part({ duration: 300, timeline, createdAt: new Date(T0 + 1000).toISOString(), segments: [{ start: 1, end: 3, text: 'Here, click, click at home.' }] });
  const later = part({ duration: 60, timeline: [[0, T0 + min(600) + 290000]] }); // mostly new audio after the repeat
  const stats = {};
  const conversations = buildConversations([bare, transcribed, later], {}, stats);
  assert.equal(stats.hiddenRepeats, 1);
  const ids = conversations.flatMap(c => c.spans.map(s => s.sessionId));
  assert.ok(ids.includes(transcribed.id) && !ids.includes(bare.id), 'the copy with a transcript is kept');
  assert.ok(ids.includes(later.id), 'audio that is mostly new is never hidden');
});

test('each hidden copy names the shown copies that hold its time', () => {
  const keepA = part({ duration: 60, timeline: [[0, T0]], segments: [{ start: 1, end: 2, text: 'first half' }] });
  const keepB = part({ duration: 60, timeline: [[0, T0 + 60000]], segments: [{ start: 1, end: 2, text: 'second half' }] });
  const old = part({ duration: 120, timeline: [[0, T0]] }); // an older copy spanning both
  const stats = {};
  buildConversations([old, keepA, keepB], {}, stats);
  assert.equal(stats.hiddenRepeats, 1);
  assert.deepEqual(stats.hiddenCopies.map(h => h.sessionId), [old.id]);
  assert.deepEqual(stats.hiddenCopies[0].heldBy.sort(), [keepA.id, keepB.id].sort());
});

test('imported audio overlapping pendant audio is never treated as a repeat', () => {
  const pendant = part({ duration: 120, timeline: [[0, T0]] });
  const imported = { ...part({ duration: 120, createdAt: new Date(T0).toISOString() }), source: 'import' };
  const stats = {};
  assert.equal(buildConversations([pendant, imported], {}, stats).length, 2);
  assert.equal(stats.hiddenRepeats, 0);
});

test('compareKeep prefers edited, then transcribed, then timed, then oldest copies', () => {
  const base = { createdAt: new Date(T0).toISOString(), segments: [] };
  const edited = { ...base, userEdited: true }, transcribed = { ...base, segments: [{ text: 'x' }] };
  const timed = { ...base, recordedStart: T0, recordedEnd: T0 + 1000, timeline: [[0, T0]] }, older = { ...base, createdAt: new Date(T0 - 1).toISOString() };
  assert.deepEqual([older, timed, transcribed, edited].sort(compareKeep), [edited, transcribed, timed, older]);
});

test('the hidden-repeat count is whole copies, not stretches of audio', () => {
  const timeline = [[0, T0], [60, T0 + min(30)], [120, T0 + min(60)]]; // three stretches per copy
  const keep = part({ duration: 180, timeline, segments: [{ start: 1, end: 2, text: 'kept copy' }] });
  const copies = [1, 2, 3].map(() => part({ duration: 180, timeline }));
  const stats = {};
  buildConversations([keep, ...copies], {}, stats);
  assert.equal(stats.hiddenRepeats, 3);
});

test('a copy that only half overlaps a better copy keeps its new audio, clipped to the uncovered part', () => {
  const kept = part({ duration: 120, timeline: [[0, T0]], createdAt: new Date(T0).toISOString(), segments: [{ start: 1, end: 2, text: 'first copy' }] });
  const half = part({ duration: 120, timeline: [[0, T0 + 60000]], createdAt: new Date(T0 + 1000).toISOString(), segments: [{ start: 10, end: 12, text: 'repeated words' }, { start: 90, end: 92, text: 'brand new words' }] });
  const stats = {};
  const [c, ...rest] = buildConversations([kept, half], {}, stats);
  assert.equal(rest.length, 0);
  assert.equal(stats.hiddenRepeats, 0);
  assert.deepEqual(c.spans, [
    { sessionId: kept.id, offset: 0, duration: 120, start: T0 },
    { sessionId: half.id, offset: 60, duration: 60, start: T0 + 120000 },
  ]);
  assert.equal(c.duration, 180);
  assert.deepEqual(c.lines.map(line => [line.text, line.at]), [['first copy', T0 + 1000], ['brand new words', T0 + 150000]]);
});

test('repeat coverage is measured against the union of shown audio, not summed per span', () => {
  const x = part({ duration: 100, timeline: [[0, T0]], createdAt: new Date(T0).toISOString() });
  const y = part({ duration: 100, timeline: [[0, T0 + 55000]], createdAt: new Date(T0 + 1000).toISOString() });
  const z = part({ duration: 210, timeline: [[0, T0 + 55000]], createdAt: new Date(T0 + 2000).toISOString() });
  const stats = {};
  const [c] = buildConversations([z, y, x], {}, stats);
  assert.equal(stats.hiddenRepeats, 0);
  assert.deepEqual(c.spans, [
    { sessionId: x.id, offset: 0, duration: 100, start: T0 },
    { sessionId: y.id, offset: 45, duration: 55, start: T0 + 100000 },
    { sessionId: z.id, offset: 100, duration: 110, start: T0 + 155000 },
  ]);
  assert.equal(c.duration, 265);
});

test('a copy almost entirely covered by a better copy is hidden as a whole', () => {
  const kept = part({ duration: 100, timeline: [[0, T0]], createdAt: new Date(T0).toISOString() });
  const repeat = part({ duration: 102, timeline: [[0, T0]], createdAt: new Date(T0 + 1000).toISOString() });
  const stats = {};
  const conversations = buildConversations([kept, repeat], {}, stats);
  assert.equal(stats.hiddenRepeats, 1);
  assert.ok(!conversations.flatMap(c => c.spans).some(span => span.sessionId === repeat.id));
});

test('audio before the first clocked page is placed back from the first anchor', () => {
  assert.equal(wallTime([[30, T0]], 5), T0 - 25000);
  const s = part({ duration: 90, timeline: [[30, T0]], segments: [{ start: 5, end: 7, text: 'Before the clock was read.' }, { start: 40, end: 42, text: 'After it.' }] });
  const conversations = buildConversations([s], {});
  assert.equal(conversations.length, 1);
  const [c] = conversations;
  assert.equal(c.start, T0 - 30000);
  assert.equal(c.duration, 90);
  assert.deepEqual(c.spans[0], { sessionId: s.id, offset: 0, duration: 30, start: T0 - 30000 });
  assert.deepEqual(c.lines.map(line => [line.text, line.at]), [['Before the clock was read.', T0 - 25000], ['After it.', T0 + 10000]]);
});

test('untimed audio sorted between timed spans does not split the timed conversation', () => {
  const a = part({ duration: 60, timeline: [[0, T0]] });
  const imported = { ...part({ duration: 10, createdAt: new Date(T0 + 90000).toISOString() }), source: 'import', title: 'Memo.m4a' };
  const b = part({ duration: 60, timeline: [[0, T0 + 120000]] });
  const conversations = buildConversations([a, imported, b], { conversationGapMinutes: 3 });
  assert.equal(conversations.length, 2);
  const timed = conversations.find(c => !c.approximate);
  assert.deepEqual(timed.spans.map(span => span.sessionId), [a.id, b.id]);
  assert.equal(conversations.find(c => c.approximate).spans[0].sessionId, imported.id);
});

test('a part whose clock stepped back is never clipped against itself', () => {
  // Clock corrected back 10 s at offset 60: the two stretches overlap on the wall clock.
  const s = part({ duration: 120, timeline: [[0, T0], [60, T0 + 50000]], segments: [{ start: 65, end: 66, text: 'after the correction' }] });
  const stats = {};
  const [c] = buildConversations([s], {}, stats);
  assert.equal(stats.hiddenRepeats, 0);
  assert.equal(c.duration, 120, 'all audio of the part is kept');
  assert.equal(c.lines.length, 1);
});

test('a long part mostly covered by a better copy still shows its minutes of unique audio', () => {
  const kept = part({ duration: 3456, timeline: [[0, T0]], createdAt: new Date(T0).toISOString(), segments: [{ start: 1, end: 2, text: 'kept copy' }] });
  const long = part({ duration: 3600, timeline: [[0, T0]], createdAt: new Date(T0 + 1000).toISOString(), segments: [{ start: 3500, end: 3502, text: 'only heard in the long part' }] });
  const stats = {};
  // The two lines are almost an hour apart, so the quiet stretch splits them (splitOnQuiet); the audio is all still there.
  const all = buildConversations([long, kept], {}, stats);
  assert.equal(stats.hiddenRepeats, 0, 'a copy with unique audio left is not hidden');
  const unique = all.flatMap(c => c.spans).filter(sp => sp.sessionId === long.id).sort((a, b) => a.offset - b.offset);
  assert.equal(unique[0].offset, 3456);
  assert.equal(unique[0].start, T0 + 3456000);
  assert.ok(Math.abs(unique.reduce((t, sp) => t + sp.duration, 0) - 144) < 1e-6, 'its 144 s of unique audio');
  assert.ok(Math.abs(all.reduce((t, c) => t + c.duration, 0) - 3600) < 1e-6);
  assert.ok(all.some(c => c.lines.some(line => line.text === 'only heard in the long part')));
});

test('repeat removal stays near-linear for a large library', () => {
  // 2,000 parts x 10 stretches = 20,000 spans; every 4th part repeats a shifted copy of the one before it.
  const sessions = [];
  const slot = i => T0 + ((i * 7919) % 20000) * 100000; // a permutation of 20,000 slots 100 s apart
  for (let k = 0; k < 2000; k++) {
    const base = k % 4 === 3 ? k - 1 : k, shift = k % 4 === 3 ? 30000 : 0;
    const timeline = Array.from({ length: 10 }, (_, i) => [i * 60, slot(base * 10 + i) + shift]);
    const s = part({ duration: 600, timeline, createdAt: new Date(T0 + k).toISOString() });
    sessions.push({ ...s, recordedEnd: Math.max(...timeline.map(([, at]) => at)) + 60000 }); // anchors are not in wall-clock order
  }
  const stats = {};
  const started = process.hrtime.bigint();
  const conversations = buildConversations(sessions, {}, stats);
  const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(elapsed < 1500, `built in ${elapsed.toFixed(0)} ms`);
  assert.equal(stats.hiddenRepeats, 0, 'shifted copies keep their 30 s of new audio');
  const total = conversations.reduce((sum, c) => sum + c.duration, 0);
  assert.equal(Math.round(total), 1500 * 600 + 500 * 10 * 30);
});

test('short clips with no speech are marked brief so the day view can fold them', () => {
  const heard = s => Object.assign(s, { autoTranscription: { state: 'done' } }); // transcribed, nothing said
  const quiet = heard(part({ duration: 9, timeline: [[0, T0]] }));
  const talk = part({ duration: 9, timeline: [[0, T0 + min(10)]], segments: [{ start: 1, end: 3, text: 'hi there' }] });
  const long = heard(part({ duration: 15, timeline: [[0, T0 + min(20)]] }));
  const pair = [heard(part({ duration: 7, timeline: [[0, T0 + min(30)]] })), heard(part({ duration: 7, timeline: [[0, T0 + min(30) + 9000]] }))];
  const byStart = Object.fromEntries(buildConversations([quiet, talk, long, ...pair], {}).map(c => [c.start, c]));
  assert.equal(byStart[T0].brief, true);
  assert.equal('brief' in byStart[T0 + min(10)], false, 'speech is never folded away');
  assert.equal('brief' in byStart[T0 + min(20)], false, '15 seconds or more is not brief');
  assert.equal(byStart[T0 + min(30)].duration, 14); assert.equal(byStart[T0 + min(30)].brief, true, 'total audio of the conversation counts');
});

test('a short clip that has not been transcribed yet is not called a clip with no speech', () => {
  const queued = Object.assign(part({ duration: 10, timeline: [[0, T0]] }), { autoTranscription: { state: 'queued' } });
  const failed = Object.assign(part({ duration: 10, timeline: [[0, T0 + min(10)]] }), { autoTranscription: { state: 'failed' } });
  const plain = part({ duration: 10, timeline: [[0, T0 + min(20)]] });
  for (const c of buildConversations([queued, failed, plain], {})) { assert.equal(c.transcribed, false); assert.equal('brief' in c, false, 'not yet known to hold no speech'); }
});

test('captures with no speech are marked: empty transcripts and the stock phrases speech models write for noise', () => {
  const { noSpeech } = require('../electron/conversations.cjs');
  assert.equal(noSpeech([]), true);
  assert.equal(noSpeech([{ text: 'Thank you.' }]), true);
  assert.equal(noSpeech([{ text: '[coughing]' }, { text: 'You' }, { text: '(sneezes)' }, { text: '♪ ♪' }]), true);
  assert.equal(noSpeech([{ text: 'Thank you, see you on Friday.' }]), false);
  assert.equal(noSpeech([{ text: 'Thank you.' }, { text: 'The invoice is ready.' }]), false);
});
