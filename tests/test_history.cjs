'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { HistoryStore, parseLifelog, parseReminder, parseChat, readZip, dayKey } = require('../electron/history.cjs');

const T = Date.UTC(2026, 10, 20, 17, 0, 0); // 2026-11-20 17:00 UTC
const lifelog = (start, title = 'Planning the weekend trip') => [
  `# ${title}`, '', '## Choosing a place', '',
  `> [You](#startMs=${start}&endMs=${start + 2000}): Where should we go this weekend?`, '',
  `> [1](#startMs=${start + 3000}&endMs=${start + 6000}): Maybe the coast,`,
  'if the weather holds.', '',
  '## Booking', '',
  `> [2](#startMs=${start + 60000}&endMs=${start + 64000}): I will book the hotel tonight.`, '',
].join('\n');

function tempDir(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
function writeExport(dir) {
  const put = (name, text) => { const f = path.join(dir, ...name.split('/')); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
  put('lifelogs/2026/11/20/2026-11-20_09h00m00s_Planning-the-weekend-trip.md', lifelog(T));
  put('lifelogs/2026/11/20/2026-11-20_11h00m00s_Second.md', lifelog(T + 2 * 3600000, 'Second conversation'));
  put('lifelogs/2026/10/01/2026-10-01_10h00m00s_October.md', lifelog(Date.UTC(2026, 9, 1, 17), 'October chat'));
  put('lifelogs/2026/10/02/2026-10-02_10h00m00s_Empty.md', '# Nothing said\n');
  put('reminders/abc.json', JSON.stringify({ title: 'Book the hotel', messageBody: 'Coast hotel for Saturday', dueTimeMs: null, status: 'suggested', createdTimeMs: T + 70000, completedTimeMs: null, source: { startTimeMs: T, endTimeMs: T + 64000, blurb: 'Trip planning' } }));
  put('reminders/broken.json', '{not json');
  put('chats/2026/11/x.json', JSON.stringify({ messages: [{ role: 'user', content: 'What did we plan?' }, { role: 'assistant', content: 'A coast trip.' }], summary: 'Trip question', createdAt: T + 90000, sharedAt: null }));
  put('pendants/p.json', JSON.stringify({ deviceSerial: 'X', firmwareVersion: '1.1.20' }));
}

// Minimal ZIP writer for tests (stored or deflated entries).
function makeZip(entries) {
  const locals = [], central = [];
  let offset = 0;
  for (const [name, text, deflate] of entries) {
    const data = Buffer.from(text), body = deflate ? zlib.deflateRawSync(data) : data, nameBuf = Buffer.from(name);
    const crc = zlib.crc32(data);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBuf.length, 26);
    const dir = Buffer.alloc(46); dir.writeUInt32LE(0x02014b50, 0); dir.writeUInt16LE(20, 4); dir.writeUInt16LE(20, 6); dir.writeUInt16LE(deflate ? 8 : 0, 10);
    dir.writeUInt32LE(crc, 16); dir.writeUInt32LE(body.length, 20); dir.writeUInt32LE(data.length, 24); dir.writeUInt16LE(nameBuf.length, 28); dir.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, body); central.push(dir, nameBuf);
    offset += 30 + nameBuf.length + body.length;
  }
  const centralBuf = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(centralBuf.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

test('parseLifelog reads title, sections, speakers, times and continuation lines', () => {
  const c = parseLifelog(lifelog(T), 'lifelogs/2026/11/20/2026-11-20_09h00m00s_Planning-the-weekend-trip.md');
  assert.equal(c.title, 'Planning the weekend trip');
  assert.equal(c.start, T); assert.equal(c.end, T + 64000);
  assert.deepEqual(c.sections.map(s => s.title), ['Choosing a place', 'Booking']);
  assert.deepEqual(c.sections[0].lines.map(l => l.speaker), ['You', '1']);
  assert.equal(c.sections[0].lines[1].text, 'Maybe the coast, if the weather holds.');
  assert.match(c.id, /^lx_[0-9a-f]{24}$/);
  assert.equal(parseLifelog('# Nothing said\n', 'x.md'), null);
  const untitled = parseLifelog(lifelog(T).replace(/^# .*\n/, ''), 'lifelogs/2026-11-20_09h00m00s_Fallback-title.md');
  assert.equal(untitled.title, 'Fallback title');
  assert.equal(parseLifelog(`> [1](#startMs=5&endMs=6): too early`, 'y.md'), null, 'implausible times are ignored');
});

test('parseReminder and parseChat keep only well-formed fields', () => {
  const r = parseReminder(JSON.stringify({ title: 'T', messageBody: 'B', createdTimeMs: T, dueTimeMs: 'soon', status: 'suggested', source: { startTimeMs: T, endTimeMs: T + 1, blurb: 'b' } }), 'r.json');
  assert.equal(r.dueAt, null); assert.equal(r.sourceStart, T); assert.equal(r.status, 'suggested');
  assert.equal(parseReminder(JSON.stringify({ title: 'no time' }), 'r2.json'), null);
  const c = parseChat(JSON.stringify({ messages: [{ role: 'user', content: 'hi' }, { role: 'system', content: 'x' }, { content: 5 }], createdAt: T }), 'c.json');
  assert.deepEqual(c.messages.map(m => m.role), ['user', 'assistant']);
});

test('importing an export folder stores encrypted months, is idempotent and serves days', async () => {
  const exportDir = tempDir('pl-export-'), root = tempDir('pl-root-');
  try {
    writeExport(exportDir);
    const key = crypto.randomBytes(32), store = new HistoryStore(root, key);
    const progress = [];
    const first = await store.importExport(exportDir, p => progress.push(p.phase));
    assert.deepEqual({ conversations: first.conversations, reminders: first.reminders, chats: first.chats, skipped: first.skipped }, { conversations: 3, reminders: 1, chats: 1, skipped: 2 });
    assert.ok(progress.includes('conversations') && progress.includes('reminders'));
    const again = await store.importExport(exportDir);
    assert.equal(again.conversations, 3, 're-importing adds nothing');
    const day = dayKey(T);
    const reopened = new HistoryStore(root, key);
    assert.equal(reopened.summary().days[day], 2);
    const conversations = reopened.day(day);
    assert.deepEqual(conversations.map(c => c.title), ['Second conversation', 'Planning the weekend trip']);
    assert.equal(reopened.reminders()[0].title, 'Book the hotel');
    assert.equal(reopened.chats()[0].summary, 'Trip question');
    for (const file of fs.readdirSync(path.join(root, 'history'))) {
      const bytes = fs.readFileSync(path.join(root, 'history', file));
      assert.equal(bytes.includes(Buffer.from('weekend')) || bytes.includes(Buffer.from('hotel')), false, `${file} is encrypted`);
    }
    assert.throws(() => new HistoryStore(root, crypto.randomBytes(32)).summary(), /authenticated/);
    assert.deepEqual(reopened.day('2026-01-01'), []);
    assert.throws(() => reopened.day('../x'), /Invalid day/);
  } finally { fs.rmSync(exportDir, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true }); }
});

test('importing the export .zip matches importing the folder', async () => {
  const exportDir = tempDir('pl-export-'), root = tempDir('pl-root-'), zipFile = path.join(os.tmpdir(), `pl-${crypto.randomUUID()}.zip`);
  try {
    writeExport(exportDir);
    const files = [];
    const walk = dir => { for (const item of fs.readdirSync(dir, { withFileTypes: true })) { const full = path.join(dir, item.name); if (item.isDirectory()) walk(full); else files.push(full); } };
    walk(exportDir);
    fs.writeFileSync(zipFile, makeZip(files.map((f, i) => [path.relative(exportDir, f).split(path.sep).join('/'), fs.readFileSync(f, 'utf8'), i % 2 === 0])));
    const result = await new HistoryStore(root, crypto.randomBytes(32)).importExport(zipFile);
    assert.deepEqual([result.conversations, result.reminders, result.chats], [3, 1, 1]);
  } finally { fs.rmSync(exportDir, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(zipFile, { force: true }); }
});

test('readZip rejects unsafe paths and non-zip files', () => {
  const bad = path.join(os.tmpdir(), `pl-${crypto.randomUUID()}.zip`), notZip = path.join(os.tmpdir(), `pl-${crypto.randomUUID()}.zip`);
  try {
    fs.writeFileSync(bad, makeZip([['../evil.md', 'x', false]]));
    assert.throws(() => readZip(bad), /unsafe path/);
    fs.writeFileSync(notZip, 'plain text');
    assert.throws(() => readZip(notZip), /not a readable \.zip/);
  } finally { fs.rmSync(bad, { force: true }); fs.rmSync(notZip, { force: true }); }
});

// Runs fn with the process timezone set to tz, restoring it afterwards.
async function inZone(tz, fn) { const old = process.env.TZ; process.env.TZ = tz; try { return await fn(); } finally { if (old === undefined) delete process.env.TZ; else process.env.TZ = old; } }
const B = Date.UTC(2026, 10, 1, 3); // Oct 31 in Los Angeles, Nov 1 in Tokyo

test('stored day partitions survive a timezone change and re-import does not duplicate', async () => {
  const exportDir = tempDir('pl-export-'), root = tempDir('pl-root-');
  try {
    writeExport(exportDir);
    const put = (name, text) => { const f = path.join(exportDir, ...name.split('/')); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
    put('lifelogs/2026/10/31/2026-10-31_20h00m00s_Boundary.md', lifelog(B, 'Boundary chat'));
    const key = crypto.randomBytes(32);
    await inZone('America/Los_Angeles', () => new HistoryStore(root, key).importExport(exportDir));
    await inZone('Asia/Tokyo', async () => {
      const reopened = new HistoryStore(root, key);
      assert.equal(reopened.summary().days['2026-11-20'], 2);
      assert.deepEqual(reopened.day('2026-11-20').map(c => c.title), ['Second conversation', 'Planning the weekend trip']);
      assert.deepEqual(reopened.day('2026-10-31').map(c => c.title), ['Boundary chat']);
      const again = await reopened.importExport(exportDir);
      assert.equal(again.conversations, 4, 're-import in another zone adds nothing');
      assert.deepEqual(reopened.day('2026-10-31').map(c => c.title), ['Boundary chat'], 'partition is kept from the first import');
      assert.deepEqual(reopened.day('2026-11-01'), []);
    });
  } finally { fs.rmSync(exportDir, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true }); }
});

test("the export's utcOffsetMinutes decides the stored day", async () => {
  const exportDir = tempDir('pl-export-'), root = tempDir('pl-root-');
  try {
    writeExport(exportDir);
    fs.mkdirSync(path.join(exportDir, 'user'), { recursive: true });
    fs.writeFileSync(path.join(exportDir, 'user', 'profile.json'), JSON.stringify({ utcOffsetMinutes: 540 }));
    await inZone('America/Los_Angeles', async () => {
      const store = new HistoryStore(root, crypto.randomBytes(32));
      await store.importExport(exportDir);
      assert.equal(store.summary().days['2026-11-21'], 2);
      assert.equal(store.day('2026-11-21').length, 2);
      assert.deepEqual(store.day('2026-11-20'), []);
    });
  } finally { fs.rmSync(exportDir, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true }); }
});

test('ids do not depend on the top folder and older full-path ids are deduplicated', async () => {
  const a = tempDir('pl-export-'), b = tempDir('pl-export-'), root = tempDir('pl-root-');
  try {
    assert.equal(parseLifelog(lifelog(T), 'Export A/lifelogs/x.md').id, parseLifelog(lifelog(T), 'lifelogs/x.md').id);
    assert.equal(parseReminder(JSON.stringify({ title: 'T', createdTimeMs: T }), 'A/reminders/r.json').id, parseReminder(JSON.stringify({ title: 'T', createdTimeMs: T }), 'reminders/r.json').id);
    writeExport(path.join(a, 'Export A')); writeExport(path.join(b, 'Limitless export (2)'));
    const key = crypto.randomBytes(32), store = new HistoryStore(root, key);
    // Records stored by an earlier version, with ids from the full path and one filed under the wrong month.
    const legacy = parseLifelog(lifelog(T), 'old/full/path.md');
    store.writeJson('2026-09', { version: 1, conversations: [{ ...legacy, id: 'lx_legacy' }] });
    store.writeJson('reminders', { version: 1, reminders: [{ id: 'lr_legacy', title: 'Book the hotel', createdAt: T + 70000 }] });
    store.writeJson('chats', { version: 1, chats: [{ id: 'lc_legacy', summary: 'Trip question', createdAt: T + 90000, messages: [] }] });
    const first = await store.importExport(a);
    assert.deepEqual([first.conversations, first.reminders, first.chats], [3, 1, 1], 'legacy duplicates are replaced');
    const reminderId = parseReminder(fs.readFileSync(path.join(a, 'Export A', 'reminders', 'abc.json'), 'utf8'), 'reminders/abc.json').id;
    assert.deepEqual(first.reminderIdMap, { lr_legacy: reminderId }, 'migrated reminder ids are reported so statuses can follow them');
    const second = await store.importExport(b);
    assert.deepEqual([second.conversations, second.reminders, second.chats], [3, 1, 1], 'a different top folder adds nothing');
    assert.deepEqual(second.reminderIdMap, {});
    const reopened = new HistoryStore(root, key);
    assert.equal(fs.existsSync(store.file('2026-09')), false, 'emptied month files are removed');
    assert.equal(reopened.day(dayKey(T)).length, 2);
  } finally { for (const d of [a, b, root]) fs.rmSync(d, { recursive: true, force: true }); }
});

test('the index survives a failure after month files are written and is rebuilt when missing or stale', async () => {
  const exportDir = tempDir('pl-export-'), root = tempDir('pl-root-');
  try {
    writeExport(exportDir);
    const key = crypto.randomBytes(32), store = new HistoryStore(root, key);
    const write = store.writeJson.bind(store);
    store.writeJson = (name, value) => { if (name === 'reminders') throw new Error('disk full'); write(name, value); };
    await assert.rejects(store.importExport(exportDir), /disk full/);
    let reopened = new HistoryStore(root, key);
    assert.equal(reopened.summary().days[dayKey(T)], 2);
    assert.equal(reopened.day(dayKey(T)).length, 2);
    fs.rmSync(store.file('index'));
    reopened = new HistoryStore(root, key);
    assert.equal(reopened.summary().conversations, 3, 'a missing index is rebuilt from month files');
    assert.equal(reopened.day(dayKey(T)).length, 2);
    write('index', { version: 1, days: {}, months: {}, conversations: 0, dirty: true });
    assert.equal(new HistoryStore(root, key).summary().days[dayKey(T)], 2, 'an index left mid-import is rebuilt');
    write('index', { version: 1, days: {}, months: { '2026-01': 1 }, conversations: 1 });
    assert.equal(new HistoryStore(root, key).summary().conversations, 3, 'an index that disagrees with the month files is rebuilt');
  } finally { fs.rmSync(exportDir, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true }); }
});

test('a day read while an import is running shows the new data afterwards', async () => {
  const first = tempDir('pl-export-'), second = tempDir('pl-export-'), root = tempDir('pl-root-');
  try {
    writeExport(first);
    const store = new HistoryStore(root, crypto.randomBytes(32));
    await store.importExport(first);
    const day = dayKey(T);
    assert.equal(store.day(day).length, 2);
    writeExport(second);
    const extra = path.join(second, 'lifelogs', '2026', '11', '20', '2026-11-20_13h00m00s_Third.md');
    fs.writeFileSync(extra, lifelog(T + 4 * 3600000, 'Third conversation'));
    const running = store.importExport(second, p => { if (p.phase === 'conversations') store.day(day); });
    for (let i = 0; i < 50; i++) { store.day(day); await new Promise(r => setImmediate(r)); }
    await running;
    assert.equal(store.day(day).length, 3, 'the third conversation is visible right after the import');
  } finally { for (const d of [first, second, root]) fs.rmSync(d, { recursive: true, force: true }); }
});

test('a legacy record without a stored day takes the re-import day, and shows in the month it was filed under', async () => {
  const exportDir = tempDir('pl-export-'), root = tempDir('pl-root-');
  try {
    writeExport(exportDir);
    const put = (name, text) => { const f = path.join(exportDir, ...name.split('/')); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
    const name = 'lifelogs/2026/10/31/2026-10-31_20h00m00s_Boundary.md';
    put(name, lifelog(B, 'Boundary chat'));
    put('user/profile.json', JSON.stringify({ utcOffsetMinutes: -420 }));
    const key = crypto.randomBytes(32);
    await inZone('Asia/Tokyo', async () => {
      // Stored by a version that kept no c.day/c.month, filed under October (Los Angeles time).
      const { day, month, ...legacy } = parseLifelog(lifelog(B, 'Boundary chat'), name);
      assert.equal(day, undefined); assert.equal(month, undefined);
      new HistoryStore(root, key).writeJson('2026-10', { version: 1, conversations: [legacy] });
      const before = new HistoryStore(root, key);
      assert.deepEqual(Object.keys(before.summary().months), ['2026-10'], 'its month comes from the file it was read from');
      assert.deepEqual(before.day('2026-10-31').map(c => c.title), ['Boundary chat']);
      const store = new HistoryStore(root, key);
      await store.importExport(exportDir);
      assert.deepEqual(store.day('2026-10-31').map(c => c.title), ['Boundary chat'], 'the export offset decides, not this PC zone');
      assert.deepEqual(store.day('2026-11-01'), []);
      assert.equal(store.summary().days['2026-10-31'], 1);
    });
  } finally { fs.rmSync(exportDir, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true }); }
});

test('an obsolete month file is removed as soon as its records are rewritten', async () => {
  const exportDir = tempDir('pl-export-'), root = tempDir('pl-root-');
  try {
    writeExport(exportDir);
    const key = crypto.randomBytes(32), store = new HistoryStore(root, key);
    const legacy = parseLifelog(lifelog(T), 'old/full/path.md');
    store.writeJson('2026-09', { version: 1, conversations: [{ ...legacy, id: 'lx_legacy' }] });
    const write = store.writeJson.bind(store), order = [];
    // The legacy record moves to 2026-11, which is written before 2026-10; stop at 2026-10.
    store.writeJson = (name, value) => { order.push(name); if (name === '2026-10') throw new Error('stopped'); write(name, value); };
    await assert.rejects(store.importExport(exportDir), /stopped/);
    assert.deepEqual(order.filter(n => /^\d{4}-\d{2}$/.test(n)), ['2026-11', '2026-10']);
    assert.equal(fs.existsSync(store.file('2026-09')), false, 'the old copy is gone once its new month is written');
    const reopened = new HistoryStore(root, key);
    assert.equal(reopened.summary().days[dayKey(T)], 2);
    assert.equal(reopened.summary().conversations, 2, 'no conversation is counted twice');
  } finally { fs.rmSync(exportDir, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true }); }
});

test('a record left in two month files is counted once, repaired and not rebuilt again', async () => {
  const exportDir = tempDir('pl-export-'), root = tempDir('pl-root-');
  try {
    writeExport(exportDir);
    const key = crypto.randomBytes(32), store = new HistoryStore(root, key);
    await store.importExport(exportDir);
    const nov = store.readJson(dayKey(T).slice(0, 7), null).conversations;
    // An import stopped after writing the new month but before removing the old one.
    const old = { ...nov[0], day: '2026-08-15', month: '2026-08' };
    store.writeJson('2026-08', { version: 1, conversations: [old] });
    const past = new Date(Date.now() - 60000); fs.utimesSync(store.file('2026-08'), past, past);
    const index = store.readJson('index', null);
    store.writeJson('index', { ...index, dirty: true });
    const reopened = new HistoryStore(root, key);
    assert.equal(reopened.summary().conversations, 3, 'the duplicate is counted once');
    assert.equal(reopened.summary().days[dayKey(T)], 2, 'the newer copy wins');
    assert.equal(reopened.summary().months['2026-08'], undefined);
    assert.equal(fs.existsSync(store.file('2026-08')), false, 'the stale copy is removed');
    const next = new HistoryStore(root, key);
    next.rebuildIndex = () => { throw new Error('rebuilt again'); };
    assert.equal(next.summary().conversations, 3, 'the repaired index is used as is on the next start');
  } finally { fs.rmSync(exportDir, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true }); }
});
