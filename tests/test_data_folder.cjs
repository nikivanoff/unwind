'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { migrateDataFolder, relocatePath, repairAfterMove, LOCK_NAME } = require('../electron/data_folder.cjs');

const base = () => fs.mkdtempSync(path.join(os.tmpdir(), 'unwind-folder-'));
const put = (p, text = 'x') => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
const read = p => fs.readFileSync(p, 'utf8');
const noSleep = () => {};
const failing = (code, times = Infinity) => { let n = 0; return { ...fs, renameSync(from, to) { if (from.endsWith('Pendant Local') && n++ < times) { const e = new Error(code); e.code = code; throw e; } fs.renameSync(from, to); } }; };

test('the Pendant Local folder is renamed to UnWind with everything inside it, and the lock is released', () => {
  const b = base();
  put(path.join(b, 'Pendant Local', 'private', 'library.enc'), 'library');
  put(path.join(b, 'Pendant Local', 'llm', 'model.gguf'), 'model');
  const r = migrateDataFolder(b);
  assert.equal(r.outcome, 'moved'); assert.equal(r.dir, path.join(b, 'UnWind'));
  assert.equal(read(path.join(b, 'UnWind', 'private', 'library.enc')), 'library');
  assert.equal(read(path.join(b, 'UnWind', 'llm', 'model.gguf')), 'model');
  assert.equal(fs.existsSync(path.join(b, 'Pendant Local')), false);
  assert.equal(fs.existsSync(path.join(b, LOCK_NAME)), false);
});

test('a new install with no old folder just uses UnWind', () => {
  const b = base();
  assert.deepEqual(migrateDataFolder(b), { outcome: 'fresh', dir: path.join(b, 'UnWind') });
});

test('once UnWind holds a library, an old folder is never touched, and a library in it is reported', () => {
  const b = base();
  put(path.join(b, 'UnWind', 'private', 'library.enc'), 'new');
  put(path.join(b, 'Pendant Local', 'private', 'library.enc'), 'old');
  const r = migrateDataFolder(b);
  assert.deepEqual(r, { outcome: 'current', dir: path.join(b, 'UnWind'), leftover: path.join(b, 'Pendant Local') });
  assert.equal(read(path.join(b, 'Pendant Local', 'private', 'library.enc')), 'old');
  assert.equal(read(path.join(b, 'UnWind', 'private', 'library.enc')), 'new');
});

test('an UnWind folder without a library is set aside, not deleted, and the library moves in', () => {
  const b = base();
  put(path.join(b, 'UnWind', 'Cache', 'data_0'), 'cache');
  put(path.join(b, 'Pendant Local', 'private', 'library.enc'), 'library');
  const r = migrateDataFolder(b, { now: Date.UTC(2026, 11, 2, 15, 0, 0) });
  assert.equal(r.outcome, 'moved');
  assert.equal(r.setAside, path.join(b, 'UnWind (unused 2026-12-02T15-00-00)'));
  assert.equal(read(path.join(r.setAside, 'Cache', 'data_0')), 'cache');
  assert.equal(read(path.join(b, 'UnWind', 'private', 'library.enc')), 'library');
});

test('a short lock by antivirus or the indexer is waited out, then the folder moves', () => {
  const b = base();
  put(path.join(b, 'Pendant Local', 'private', 'library.enc'), 'library');
  let slept = 0;
  const r = migrateDataFolder(b, { fsImpl: failing('EPERM', 2), sleep: () => slept++ });
  assert.equal(r.outcome, 'moved'); assert.equal(slept, 2);
  assert.equal(read(path.join(b, 'UnWind', 'private', 'library.enc')), 'library');
});

test('when Pendant Local is still running the rename keeps failing: nothing moves and the app must not start', () => {
  const b = base();
  put(path.join(b, 'Pendant Local', 'private', 'library.enc'), 'library');
  put(path.join(b, 'UnWind', 'Cache', 'data_0'), 'cache');
  const r = migrateDataFolder(b, { fsImpl: failing('EBUSY'), sleep: noSleep });
  assert.deepEqual(r, { outcome: 'in-use', dir: null, error: 'EBUSY' });
  assert.equal(read(path.join(b, 'Pendant Local', 'private', 'library.enc')), 'library');
  assert.equal(read(path.join(b, 'UnWind', 'Cache', 'data_0')), 'cache', 'the set-aside folder is put back');
  assert.equal(fs.existsSync(path.join(b, LOCK_NAME)), false);
});

test('two starts at once take turns: the second waits for the lock and finds the moved library, never sets it aside', () => {
  const b = base();
  put(path.join(b, 'Pendant Local', 'private', 'library.enc'), 'library');
  put(path.join(b, LOCK_NAME), 'held by the first start');
  // While the second start waits, the first finishes: it moves the folder and releases the lock.
  const firstFinishes = () => { fs.renameSync(path.join(b, 'Pendant Local'), path.join(b, 'UnWind')); fs.unlinkSync(path.join(b, LOCK_NAME)); };
  const r = migrateDataFolder(b, { sleep: firstFinishes });
  assert.deepEqual(r, { outcome: 'current', dir: path.join(b, 'UnWind'), leftover: null });
  assert.equal(read(path.join(b, 'UnWind', 'private', 'library.enc')), 'library');
  assert.deepEqual(fs.readdirSync(b).sort(), ['UnWind']);
});

test('a stale lock left by a crash does not block the move', () => {
  const b = base();
  put(path.join(b, 'Pendant Local', 'private', 'library.enc'), 'library');
  put(path.join(b, LOCK_NAME));
  const old = new Date(Date.now() - 5 * 60000); fs.utimesSync(path.join(b, LOCK_NAME), old, old);
  assert.equal(migrateDataFolder(b, { sleep: noSleep }).outcome, 'moved');
});

test('an unexpected rename error is raised, never treated as success', () => {
  const b = base();
  put(path.join(b, 'Pendant Local', 'private', 'library.enc'));
  assert.throws(() => migrateDataFolder(b, { fsImpl: failing('EIO'), sleep: noSleep }), /EIO/);
  assert.ok(fs.existsSync(path.join(b, 'Pendant Local', 'private', 'library.enc')));
});

test('a model path saved in the old folder follows the move, and the recordings that failed for it are transcribed again', () => {
  const b = base();
  try {
    const oldModel = path.join(b, 'Pendant Local', 'models', 'large-v3-turbo'), newModel = path.join(b, 'UnWind', 'models', 'large-v3-turbo');
    put(path.join(newModel, 'model.bin'));
    assert.equal(relocatePath(oldModel, b), newModel);
    assert.equal(relocatePath(path.join(b, 'Pendant LocalX', 'm'), b), path.join(b, 'Pendant LocalX', 'm'), 'only the folder itself');
    assert.equal(relocatePath('D:/models/tiny', b), 'D:/models/tiny');
    const err = 'Model must be an existing absolute local directory; downloads are disabled';
    const failed = (id, extra = {}) => ({ id, status: 'error', error: err, autoTranscription: { state: 'failed', finalized: true, reason: 'transcription_failed', enrolledAt: 'e' }, ...extra });
    const lib = { settings: { modelPath: oldModel }, tombstones: ['gone'], sessions: [
      failed('a'), failed('b', { status: 'interrupted' }), failed('gone'), failed('edited', { userEdited: true }),
      { id: 'other', status: 'error', error: 'CUDA out of memory', autoTranscription: { state: 'failed', finalized: true } },
      { id: 'done', status: 'ready', error: '', segments: [{ text: 'hi' }], autoTranscription: { state: 'done' } },
    ] };
    assert.deepEqual(repairAfterMove(lib, { base: b }), { modelPath: true, requeued: 2 });
    assert.equal(lib.settings.modelPath, newModel);
    const by = id => lib.sessions.find(s => s.id === id);
    assert.equal(by('a').autoTranscription.state, 'queued'); assert.equal(by('a').status, 'ready'); assert.equal(by('a').error, '');
    assert.equal(by('b').status, 'interrupted', 'an interrupted copy stays marked interrupted');
    assert.equal(by('gone').autoTranscription.state, 'failed'); assert.equal(by('edited').autoTranscription.state, 'failed');
    assert.equal(by('other').autoTranscription.state, 'failed', 'other failures are not retried');
    assert.deepEqual(repairAfterMove(lib, { base: b }), { modelPath: false, requeued: 0 }, 'running it again changes nothing');
    const missing = { settings: { modelPath: path.join(b, 'Pendant Local', 'models', 'nope') }, sessions: [failed('x')] };
    assert.deepEqual(repairAfterMove(missing, { base: b }), { modelPath: false, requeued: 0 }, 'no model at the new place: nothing queued to fail again');
  } finally { fs.rmSync(b, { recursive: true, force: true }); }
});
