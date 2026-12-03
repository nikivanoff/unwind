'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const backup = require('../electron/backup.cjs');

function fakeVault(audio = {}) { return { audio: new Map(Object.entries(audio)), hasAudio(id) { return this.audio.has(id); }, readAudio(id) { return this.audio.get(id); }, writeAudio(id, b) { this.audio.set(id, Buffer.from(b)); } }; }
function fakeHistory(dir, files = {}) { fs.mkdirSync(dir, { recursive: true }); const h = { dir, cache: new Map(), summaryCache: 1, data: { ...files }, file: n => path.join(dir, n + '.enc'), readJson(n, f) { return n in this.data ? structuredClone(this.data[n]) : f; }, writeJson(n, v) { this.data[n] = structuredClone(v); fs.writeFileSync(this.file(n), 'x'); } }; for (const n of Object.keys(files)) fs.writeFileSync(h.file(n), 'x'); return h; }
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pl-backup-'));

test('export writes a documented folder without secrets, and import adds only what is missing', async () => {
  const lib = { sessions: [{ id: 'a1', title: 'One', audioFormat: 'wav', segments: [{ text: 'hello' }] }, { id: 'b2', title: 'Two', audioFormat: '', segments: [] }], tombstones: [], settings: { autoSync: true, mcpToken: 'secret', aiEndpoint: 'http://127.0.0.1:1' }, mcp: { tokenHash: 'h' }, categories: ['Work', 'Ideas'], captureCategories: { c_a1_0: ['Ideas'] }, askChats: [{ id: 'ask_1', messages: [] }] };
  const src = tmp(), dest = tmp();
  const hist = fakeHistory(path.join(src, 'history'), { '2025-03': { version: 1, conversations: [{ id: 'lx_1', day: '2025-03-01' }] }, reminders: { reminders: [{ id: 'r1' }] }, index: { months: {} } });
  const out = await backup.exportAll({ library: lib, vault: fakeVault({ a1: Buffer.from('RIFFaudio') }), history: hist, appVersion: '9.9.9', dest, includeAudio: true });
  const manifest = JSON.parse(fs.readFileSync(path.join(out.dir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.format, 'pendant-local-export'); assert.equal(manifest.formatVersion, backup.FORMAT_VERSION);
  assert.deepEqual(manifest.files.map(f => f.path).sort(), ['README.md', 'audio/a1.wav', 'history/2025-03.json', 'history/reminders.json', 'library.json']);
  const exported = JSON.parse(fs.readFileSync(path.join(out.dir, 'library.json'), 'utf8'));
  assert.equal(exported.mcp, undefined); assert.equal(exported.settings.mcpToken, undefined); assert.equal(exported.settings.autoSync, true);

  // Into a library that already has b2 (kept as is) and a deleted a1? No: a1 is new there.
  const target = { sessions: [{ id: 'b2', title: 'Mine', segments: [] }], tombstones: [], settings: {}, categories: ['Work'], captureCategories: {} };
  const vault = fakeVault(), th = fakeHistory(path.join(tmp(), 'history'), { '2025-03': { version: 1, conversations: [{ id: 'lx_0' }] } });
  const result = await backup.importAll({ dir: out.dir, library: target, vault, history: th });
  assert.deepEqual(target.sessions.map(s => [s.id, s.title]), [['b2', 'Mine'], ['a1', 'One']], 'existing recordings are never overwritten');
  assert.equal(vault.readAudio('a1').toString(), 'RIFFaudio');
  assert.deepEqual(target.categories, ['Work', 'Ideas']); assert.deepEqual(target.captureCategories, { c_a1_0: ['Ideas'] });
  assert.deepEqual(th.data['2025-03'].conversations.map(c => c.id), ['lx_0', 'lx_1']); assert.equal(th.summaryCache, undefined);
  assert.equal(result.recordings, 1); assert.equal(result.audio, 1); assert.equal(result.chats, 1);
  // Importing again adds nothing.
  assert.equal((await backup.importAll({ dir: out.dir, library: target, vault, history: th })).recordings, 0);
});

test('a damaged, foreign or newer export is refused before anything changes', async () => {
  const dest = tmp(), lib = { sessions: [{ id: 'a1', title: 'One' }], tombstones: [], settings: {} };
  const out = await backup.exportAll({ library: lib, vault: fakeVault({ a1: Buffer.from('x') }), history: null, appVersion: '1', dest });
  fs.appendFileSync(path.join(out.dir, 'audio', 'a1.wav'), 'tampered');
  const target = { sessions: [], tombstones: [], settings: {} };
  await assert.rejects(backup.importAll({ dir: out.dir, library: target, vault: fakeVault(), history: null }), /does not match its checksum/);
  assert.equal(target.sessions.length, 0);
  const m = JSON.parse(fs.readFileSync(path.join(out.dir, 'manifest.json'), 'utf8'));
  fs.writeFileSync(path.join(out.dir, 'manifest.json'), JSON.stringify({ ...m, formatVersion: backup.FORMAT_VERSION + 1 }));
  assert.throws(() => backup.readManifest(out.dir), /newer UnWind/);
  fs.writeFileSync(path.join(out.dir, 'manifest.json'), '{"format":"other"}');
  assert.throws(() => backup.readManifest(out.dir), /not an UnWind export/);
});
