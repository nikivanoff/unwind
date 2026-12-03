'use strict';
// Lifelog editing: pendant conversations (lines routed to their part sessions,
// title/summary/headings as a conversation override) and imported Limitless
// conversations (encrypted overlay that survives re-import).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildConversations } = require('../electron/conversations.cjs');
const { applyAi, linesHash } = require('../electron/ai.cjs');
const { parseEdit, applyEdits, editPendantConversation, undoPendantEdit, lineKey } = require('../electron/conversation_edits.cjs');
const { segments } = require('../electron/core.cjs');
const { HistoryStore, parseLifelog, dayKey } = require('../electron/history.cjs');
const { upgradeIneligible, ineligible } = require('../electron/autotranscription.cjs');

const T0 = Date.UTC(2026, 10, 25, 14, 0, 0);
let next = 0;
const uid = () => `00000000-0000-4000-8000-${String(++next).padStart(12, '0')}`;
function part(duration, start, segs) {
  return { id: uid(), title: 'Pendant copy', createdAt: new Date(start).toISOString(), source: 'pendant', status: 'ready', duration, segments: segs, userEdited: false, captureMode: 'stored',
    timeline: [[0, start]], recordedStart: start, recordedEnd: start + duration * 1000 };
}
// Two consecutive parts of one conversation, plus AI results (title + a section).
function fixture() {
  const a = part(60, T0, [{ start: 1, end: 3, text: 'Morning, how are you doing today?' }, { start: 10, end: 12, text: 'Pretty good, thanks.' }, { start: 20, end: 22, text: 'Um.' }]);
  const b = part(60, T0 + 60000, [{ start: 2, end: 5, text: 'Let us plan the weekend trip.' }, { start: 30, end: 33, text: 'I will book the hotel.' }]);
  const library = { sessions: [a, b], tombstones: [], settings: {}, ai: {}, conversationEdits: {} };
  const build = () => {
    const list = buildConversations(library.sessions, library.settings);
    applyAi(list, library.ai, library.sessions);
    return applyEdits(list, library.conversationEdits, library.sessions);
  };
  const c0 = build()[0];
  library.ai[c0.id] = { hash: linesHash(c0.lines), title: 'AI title: weekend planning', summary: 'AI summary.', actionItems: [], sections: [{ startLine: 0, title: 'Greetings' }, { startLine: 3, title: 'Planning' }], model: 'test', at: 'x' };
  const helpers = { getSession: sid => library.sessions.find(s => s.id === sid), segments, busy: () => false };
  return { a, b, library, build, helpers };
}

test('a fixture conversation spans both parts and shows the AI title and sections', () => {
  const { build } = fixture();
  const [c] = build();
  assert.equal(c.lines.length, 5);
  assert.equal(c.title, 'AI title: weekend planning');
  assert.deepEqual(c.lines.filter(l => l.section).map(l => l.section), ['Greetings', 'Planning']);
  assert.equal(c.edited, undefined);
});

test('line edits are routed to their part sessions with Library protections', () => {
  const { a, b, library, build, helpers } = fixture();
  const c = build()[0];
  const line = text => c.lines.find(l => l.text === text);
  const edit = parseEdit({ lines: [
    { ref: { sessionId: line('I will book the hotel.').sessionId, offset: line('I will book the hotel.').offset }, text: 'I will book the coast hotel tonight.', speaker: 'Grace' },
    { ref: { sessionId: line('Um.').sessionId, offset: line('Um.').offset }, deleted: true },
    { ref: { sessionId: line('Pretty good, thanks.').sessionId, offset: line('Pretty good, thanks.').offset }, speaker: 'Emmett' },
  ] });
  editPendantConversation(library, c, edit, helpers);
  assert.equal(a.userEdited, true); assert.equal(b.userEdited, true);
  assert.deepEqual(a.segments.map(s => s.text), ['Morning, how are you doing today?', 'Pretty good, thanks.'], 'the deleted line is gone from its part');
  assert.equal(a.segments[1].speaker, 'Emmett');
  assert.deepEqual(b.segments[1], { start: 30, end: 33, text: 'I will book the coast hotel tonight.', speaker: 'Grace' });
  assert.equal(a.revisions.length, 1); assert.equal(a.revisions[0].source, 'lifelog');
  const rebuilt = build()[0];
  assert.equal(rebuilt.edited, true);
  assert.ok(rebuilt.lines.some(l => l.text === 'I will book the coast hotel tonight.' && l.speaker === 'Grace'));
  // Automatic transcription and re-transcription never replace an edited part.
  assert.equal(upgradeIneligible(b, library, () => true, 'large-v3-turbo'), 'edited');
});

test('title, summary and headings survive an AI re-run and a conversation rebuild', () => {
  const { library, build, helpers } = fixture();
  let c = build()[0];
  const planning = c.lines.find(l => l.section === 'Planning'), greetings = c.lines.find(l => l.section === 'Greetings');
  editPendantConversation(library, c, parseEdit({ title: 'Weekend trip with Grace', summary: 'We planned the coast trip.', sections: [{ ref: { sessionId: planning.sessionId, offset: planning.offset }, title: 'Booking the hotel' }, { ref: { sessionId: greetings.sessionId, offset: greetings.offset }, title: '' }] }), helpers);
  c = build()[0];
  assert.equal(c.title, 'Weekend trip with Grace');
  assert.equal(c.summary, 'We planned the coast trip.');
  assert.deepEqual(c.lines.filter(l => l.section).map(l => l.section), ['Booking the hotel'], 'an emptied heading is removed');
  // The AI analyses the conversation again (same lines): its new title never wins.
  library.ai[c.id] = { ...library.ai[c.id], title: 'A newer AI title', summary: 'A newer AI summary.', at: 'y' };
  c = build()[0];
  assert.equal(c.title, 'Weekend trip with Grace');
  assert.equal(c.summary, 'We planned the coast trip.');
  assert.ok(library.conversationEdits[c.id].firstSessionId);
});

test('a title override follows its first part when the conversation is regrouped', () => {
  const { library, build, helpers } = fixture();
  const c = build()[0];
  editPendantConversation(library, c, parseEdit({ title: 'Kept title' }), helpers);
  // A new earlier recording joins the conversation: its id changes, the first part stays inside it.
  library.sessions.push(part(30, T0 - 40000, [{ start: 1, end: 2, text: 'Hello there everyone.' }]));
  const regrouped = build();
  assert.equal(regrouped.length, 1);
  assert.notEqual(regrouped[0].id, c.id);
  assert.equal(regrouped[0].title, 'Kept title');
});

test('undo puts the parts and the override back exactly', () => {
  const { a, b, library, build, helpers } = fixture();
  const c = build()[0];
  const before = JSON.stringify([a.segments, b.segments, a.userEdited, b.userEdited]);
  const line = c.lines[4];
  const undo = editPendantConversation(library, c, parseEdit({ title: 'Changed', lines: [{ ref: { sessionId: line.sessionId, offset: line.offset }, text: 'Changed text.' }] }), helpers);
  undoPendantEdit(library, undo, helpers.getSession);
  assert.equal(JSON.stringify([a.segments, b.segments, a.userEdited, b.userEdited]), before);
  assert.equal(library.conversationEdits[c.id], undefined);
  assert.equal(build()[0].title, 'AI title: weekend planning');
  assert.equal((b.revisions || []).length, 0);
});

test('edits are validated and refused while that part is being transcribed', () => {
  const { library, build, helpers } = fixture();
  const c = build()[0];
  assert.throws(() => parseEdit({ title: '   ' }), /title/);
  assert.throws(() => parseEdit({ lines: [{ ref: {}, speaker: 'x'.repeat(61) }] }), /speaker/);
  assert.equal(parseEdit({ lines: [{ ref: {}, text: '   ' }] }).lines[0].deleted, true, 'emptying a line deletes it');
  assert.throws(() => editPendantConversation(library, c, parseEdit({ lines: [{ ref: { sessionId: 'nope', offset: 1 }, text: 'x' }] }), helpers), /does not belong/);
  assert.throws(() => editPendantConversation(library, c, parseEdit({ lines: [{ ref: { sessionId: c.lines[0].sessionId, offset: 999 }, text: 'x' }] }), helpers), /changed since/);
  const busy = { ...helpers, busy: () => true };
  assert.throws(() => editPendantConversation(library, c, parseEdit({ lines: [{ ref: { sessionId: c.lines[0].sessionId, offset: c.lines[0].offset }, text: 'x' }] }), busy), /Cancel transcription/);
  assert.equal(library.sessions.some(s => s.userEdited), false, 'a refused edit changes nothing');
});

test('lineKey is stable for a part and segment start', () => {
  assert.equal(lineKey('s1', 1.2345), 's1@1235');
});

// ---------- Imported Limitless history ----------
const T = Date.UTC(2026, 10, 20, 17, 0, 0);
const lifelog = (start, title = 'Planning the weekend trip') => [
  `# ${title}`, '', '## Choosing a place', '',
  `> [You](#startMs=${start}&endMs=${start + 2000}): Where should we go this weekend?`, '',
  `> [1](#startMs=${start + 3000}&endMs=${start + 6000}): Maybe the coast,`, 'if the weather holds.', '',
  '## Booking', '',
  `> [2](#startMs=${start + 60000}&endMs=${start + 64000}): I will book the hotel tonight.`, '',
].join('\n');
function exportDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-edit-export-'));
  const f = path.join(dir, 'lifelogs', '2026', '11', '20', '2026-11-20_09h00m00s_Planning.md');
  fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, lifelog(T));
  return dir;
}

test('imported conversations can be edited, the edits are encrypted and survive re-import', async () => {
  const src = exportDir(), root = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-edit-root-'));
  try {
    const key = crypto.randomBytes(32), store = new HistoryStore(root, key);
    await store.importExport(src);
    const day = dayKey(T);
    let [c] = store.day(day);
    assert.deepEqual(c.sections.flatMap(s => s.lines.map(l => l.key)), ['0:0', '0:1', '1:0']);
    const prior = store.editConversation(c.id, day, parseEdit({ title: 'Coast trip', summary: 'Picked the coast.', sections: [{ ref: { section: 1 }, title: 'Hotel' }],
      lines: [{ ref: { key: '0:1' }, text: 'Maybe the coast, if the weather holds up.', speaker: 'Grace' }, { ref: { key: '0:0' }, deleted: true }] }));
    assert.equal(prior, null);
    const check = list => {
      const [x] = list;
      assert.equal(x.title, 'Coast trip'); assert.equal(x.summary, 'Picked the coast.'); assert.equal(x.edited, true);
      assert.deepEqual(x.sections.map(s => s.title), ['Choosing a place', 'Hotel']);
      assert.deepEqual(x.sections[0].lines.map(l => [l.key, l.speaker, l.text]), [['0:1', 'Grace', 'Maybe the coast, if the weather holds up.']]);
    };
    check(store.day(day));
    // Encrypted on disk.
    const edits = fs.readFileSync(path.join(root, 'history', 'edits.enc'));
    assert.equal(edits.includes(Buffer.from('Coast trip')), false);
    // Importing the same export again keeps the edits; so does a fresh store.
    await store.importExport(src);
    check(store.day(day));
    check(new HistoryStore(root, key).day(day));
    // Undo.
    [c] = store.day(day);
    store.restoreEdit(c.id, prior);
    assert.equal(store.day(day)[0].title, 'Planning the weekend trip');
    assert.equal(store.day(day)[0].edited, undefined);
    assert.throws(() => store.editConversation(c.id, day, parseEdit({ lines: [{ ref: { key: '9:9' }, text: 'x' }] })), /changed since/);
    assert.throws(() => store.editConversation('lx_nope', day, parseEdit({ title: 'x' })), /no longer be found/);
  } finally { fs.rmSync(src, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true }); }
});

test('edits move with a legacy record whose id changes on re-import', async () => {
  const src = exportDir(), root = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-edit-root-'));
  try {
    const key = crypto.randomBytes(32), store = new HistoryStore(root, key);
    const legacy = { ...parseLifelog(lifelog(T), 'old/full/path.md'), id: 'lx_legacy' };
    legacy.day = dayKey(T); legacy.month = legacy.day.slice(0, 7);
    store.writeJson(legacy.month, { version: 1, conversations: [legacy] });
    store.editConversation('lx_legacy', legacy.day, parseEdit({ title: 'My own title' }));
    await store.importExport(src);
    const [c] = store.day(legacy.day);
    assert.notEqual(c.id, 'lx_legacy');
    assert.equal(c.title, 'My own title');
  } finally { fs.rmSync(src, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true }); }
});

test('automatic transcription skips a part edited in Lifelog', () => {
  const { a, library, build, helpers } = fixture();
  const c = build()[0];
  editPendantConversation(library, c, parseEdit({ lines: [{ ref: { sessionId: a.id, offset: 1 }, text: 'Morning!' }] }), helpers);
  a.autoTranscription = { state: 'queued', finalized: true };
  assert.notEqual(ineligible(a, library, () => true), '', 'an edited part is never re-transcribed automatically');
});
