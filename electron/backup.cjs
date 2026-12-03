'use strict';
// Export everything to a plain, documented folder, and import such a folder
// back (this PC or another). The format is described in docs/EXPORT_FORMAT.md;
// keep both in step. Every version of this app must import every older format
// version (add a migration in MIGRATIONS when FORMAT_VERSION goes up).
//
// Folder layout (formatVersion 1):
//   manifest.json      format, formatVersion, app version, time, counts, and
//                      every other file with its size and SHA-256
//   README.md          what the folder is, for a person who finds it
//   library.json       recordings (sessions with transcripts), edits,
//                      categories, reminders state, AI results, Ask chats,
//                      settings (no secrets)
//   history/<name>.json  imported Limitless history (months, reminders, chats, edits)
//   audio/<sessionId>.wav  each recording's audio, unencrypted (optional)
//
// Never exported: encryption keys, the pendant protection key, the recovery
// key, the MCP access token (only its hash is stored anyway), pendant copy
// evidence (.source/.journal), search indexes (rebuilt on demand).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const FORMAT = 'pendant-local-export';
const FORMAT_VERSION = 1;
// Library fields that are never written to an export.
const PRIVATE_LIBRARY_KEYS = new Set(['mcp']);
const PRIVATE_SETTING = /token|secret|password|apikey|api_key|privatekey|recovery/i;
const SESSION_ID = /^[A-Za-z0-9_-]{1,120}$/;
const HISTORY_NAME = /^(\d{4}-\d{2}|reminders|chats|edits)$/;
const MIGRATIONS = {}; // { [fromVersion]: data => dataOfNextVersion }

const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');
const tick = () => new Promise(r => setImmediate(r));
const pad = n => String(n).padStart(2, '0');
function stamp(d = new Date()) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}${pad(d.getMinutes())}`; }

function exportableLibrary(library) {
  const out = {};
  for (const [k, v] of Object.entries(library || {})) if (!PRIVATE_LIBRARY_KEYS.has(k)) out[k] = structuredClone(v);
  if (out.settings && typeof out.settings === 'object') for (const k of Object.keys(out.settings)) if (PRIVATE_SETTING.test(k)) delete out.settings[k];
  // Calendar accounts: never their sign-in tokens (reconnect after an import).
  if (out.calendar && Array.isArray(out.calendar.accounts)) out.calendar.accounts = out.calendar.accounts.map(({ tokens, ...rest }) => rest);
  return out;
}

function readme(manifest) {
  return [
    '# UnWind export', '',
    `Exported ${manifest.exportedAt} by UnWind ${manifest.appVersion} (format ${manifest.format}, version ${manifest.formatVersion}).`, '',
    'This folder is NOT encrypted. It holds your recordings, transcripts and settings in plain files:', '',
    '- `library.json`: recordings with their transcripts, your edits, categories, reminders, AI summaries and Ask chats.',
    '- `history/`: your imported Limitless history, one file per month plus reminders, chats and edits.',
    manifest.includesAudio ? '- `audio/`: each recording as a WAV file named by its recording id.' : '- Audio was not included in this export.',
    '- `manifest.json`: the list of files with their SHA-256 checksums.', '',
    'To bring it back: UnWind → Settings → Export and import → Import an export, and choose this folder.',
    'Import only adds what is missing; it never deletes or overwrites what is already in the app.', '',
    'Keep it somewhere private. Encryption keys, your pendant protection key and recovery key are never exported.', '',
  ].join('\n');
}

// deps: {library, vault, history, appVersion, dest, includeAudio, onProgress(done,total,phase)}
async function exportAll({ library, vault, history, appVersion, dest, includeAudio = true, onProgress = () => {} }) {
  if (!dest || !fs.existsSync(dest)) throw new Error('Choose a folder to export into.');
  let dir = path.join(dest, `UnWind export ${stamp()}`);
  for (let n = 2; fs.existsSync(dir); n++) dir = path.join(dest, `UnWind export ${stamp()} (${n})`);
  fs.mkdirSync(dir, { recursive: true });
  const files = [];
  const write = (rel, data) => { const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8'); const file = path.join(dir, ...rel.split('/')); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, buf); files.push({ path: rel, bytes: buf.length, sha256: sha256(buf) }); };

  const data = exportableLibrary(library);
  write('library.json', JSON.stringify(data, null, 1));
  const names = history ? (() => { try { return fs.readdirSync(history.dir).map(f => f.replace(/\.enc$/, '')).filter(n => HISTORY_NAME.test(n)).sort(); } catch { return []; } })() : [];
  const audioIds = includeAudio ? (library.sessions || []).filter(s => SESSION_ID.test(s.id) && vault.hasAudio(s.id)).map(s => s.id) : [];
  const total = names.length + audioIds.length + 2;
  let done = 1; onProgress(done, total, 'library');
  for (const name of names) { write(`history/${name}.json`, JSON.stringify(history.readJson(name, null))); onProgress(++done, total, 'history'); await tick(); }
  for (const id of audioIds) { write(`audio/${id}.wav`, vault.readAudio(id)); onProgress(++done, total, 'audio'); await tick(); }
  const manifest = {
    format: FORMAT, formatVersion: FORMAT_VERSION, appVersion, exportedAt: new Date().toISOString(), includesAudio: !!includeAudio,
    counts: { recordings: (data.sessions || []).length, audioFiles: audioIds.length, historyFiles: names.length },
    files,
  };
  write('README.md', readme(manifest));
  manifest.files = files; // README included
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 1));
  onProgress(total, total, 'done');
  return { dir, ...manifest.counts, bytes: files.reduce((t, f) => t + f.bytes, 0) };
}

function readManifest(dir) {
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')); } catch { throw new Error('This folder is not an UnWind export (manifest.json is missing or unreadable).'); }
  if (manifest?.format !== FORMAT || !Number.isInteger(manifest.formatVersion)) throw new Error('This folder is not an UnWind export.');
  if (manifest.formatVersion > FORMAT_VERSION) throw new Error(`This export was made by a newer UnWind (format ${manifest.formatVersion}). Update the app, then import it.`);
  if (!Array.isArray(manifest.files)) throw new Error('The export manifest has no file list.');
  return manifest;
}

// Every listed file must exist inside the folder with the listed size and checksum.
function verify(dir, manifest) {
  const root = path.resolve(dir);
  for (const f of manifest.files) {
    if (typeof f?.path !== 'string' || f.path.includes('..') || path.isAbsolute(f.path)) throw new Error('The export manifest lists an invalid path.');
    const file = path.resolve(root, ...f.path.split('/'));
    if (!file.startsWith(root + path.sep)) throw new Error('The export manifest lists a path outside the folder.');
    let buf; try { buf = fs.readFileSync(file); } catch { throw new Error(`The export is missing ${f.path}.`); }
    if (buf.length !== f.bytes || sha256(buf) !== f.sha256) throw new Error(`${f.path} does not match its checksum: the export is damaged or was changed.`);
  }
}

function mergeById(target = [], incoming = []) {
  const have = new Set(target.map(x => x?.id).filter(Boolean)); let added = 0;
  for (const x of incoming) if (x?.id && !have.has(x.id)) { target.push(x); have.add(x.id); added++; }
  return added;
}
function mergeKeys(target, incoming) { let added = 0; for (const [k, v] of Object.entries(incoming || {})) if (!(k in target)) { target[k] = v; added++; } return added; }

// Adds what is missing; never deletes or overwrites. deps: {library, vault, history}
async function importAll({ dir, library, vault, history, onProgress = () => {} }) {
  const manifest = readManifest(dir);
  verify(dir, manifest);
  let data = JSON.parse(fs.readFileSync(path.join(dir, 'library.json'), 'utf8'));
  for (let v = manifest.formatVersion; v < FORMAT_VERSION; v++) data = MIGRATIONS[v](data);
  const result = { recordings: 0, audio: 0, historyConversations: 0, categories: 0, chats: 0 };
  const tomb = new Set(library.tombstones || []);
  const have = new Set((library.sessions || []).map(s => s.id));
  const incoming = (Array.isArray(data.sessions) ? data.sessions : []).filter(s => s && SESSION_ID.test(s.id) && !have.has(s.id) && !tomb.has(s.id));
  const listed = new Set(manifest.files.map(f => f.path));
  let done = 0; const total = incoming.length + 1;
  for (const s of incoming) {
    const rel = `audio/${s.id}.wav`;
    if (listed.has(rel)) { vault.writeAudio(s.id, fs.readFileSync(path.join(dir, 'audio', `${s.id}.wav`))); result.audio++; }
    else if (s.audioFormat) s.audioFormat = '';
    if (s.status === 'recording' || s.status === 'transcribing') s.status = 'ready';
    library.sessions.push(s); result.recordings++;
    onProgress(++done, total, 'recordings'); await tick();
  }
  if (!library.conversationEdits || typeof library.conversationEdits !== 'object') library.conversationEdits = {};
  mergeKeys(library.conversationEdits, data.conversationEdits);
  if (Array.isArray(data.categories)) { if (!Array.isArray(library.categories)) library.categories = []; for (const c of data.categories) if (typeof c === 'string' && !library.categories.some(x => x.toLowerCase() === c.toLowerCase())) { library.categories.push(c); result.categories++; } }
  if (!library.captureCategories || typeof library.captureCategories !== 'object') library.captureCategories = {};
  mergeKeys(library.captureCategories, data.captureCategories);
  if (Array.isArray(data.askChats)) { if (!Array.isArray(library.askChats)) library.askChats = []; result.chats = mergeById(library.askChats, data.askChats); }
  for (const key of ['ai', 'aiReminders', 'reminderStatus']) {
    if (data[key] && typeof data[key] === 'object' && !Array.isArray(data[key])) { if (!library[key] || typeof library[key] !== 'object') library[key] = {}; mergeKeys(library[key], data[key]); }
    else if (Array.isArray(data[key])) { if (!Array.isArray(library[key])) library[key] = []; mergeById(library[key], data[key]); }
  }
  if (history) {
    for (const f of manifest.files) {
      const m = /^history\/([^/]+)\.json$/.exec(f.path); if (!m || !HISTORY_NAME.test(m[1])) continue;
      const value = JSON.parse(fs.readFileSync(path.join(dir, 'history', `${m[1]}.json`), 'utf8')); if (!value) continue;
      const name = m[1], existing = history.readJson(name, null);
      if (/^\d{4}-\d{2}$/.test(name)) { const target = existing || { version: 1, conversations: [] }; result.historyConversations += mergeById(target.conversations, value.conversations || []); history.writeJson(name, target); }
      else if (name === 'reminders') { const target = existing || { reminders: [] }; mergeById(target.reminders, value.reminders || []); history.writeJson(name, target); }
      else if (name === 'chats') { const target = existing || { chats: [] }; mergeById(target.chats, value.chats || []); history.writeJson(name, target); }
      else if (name === 'edits') { const target = existing || { version: 1, conversations: {} }; mergeKeys(target.conversations, value.conversations || {}); history.writeJson(name, target); }
    }
    try { fs.rmSync(history.file('index'), { force: true }); } catch { /* rebuilt below */ }
    history.cache?.clear?.(); history.summaryCache = undefined;
  }
  onProgress(total, total, 'done');
  return { ...result, from: manifest.appVersion, exportedAt: manifest.exportedAt };
}

module.exports = { FORMAT, FORMAT_VERSION, exportAll, importAll, readManifest, verify, exportableLibrary };
