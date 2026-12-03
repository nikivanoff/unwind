'use strict';
// Imported Limitless history: conversations (lifelogs), reminders and Ask chats
// from a Limitless data export, kept in their own encrypted month files so the
// main library stays small. Text only: the export carries no audio.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { encrypt, decrypt, atomicWrite } = require('./core.cjs');

const HISTORY_AAD = Buffer.from('pendant-local:history:v1');
const MAX_ZIP_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_ENTRY_BYTES = 64 * 1024 * 1024;
const MAX_ENTRIES = 200000;
const MAX_TOTAL_UNCOMPRESSED = 4 * 1024 * 1024 * 1024;
const MIN_MS = 946684800000; // 2000-01-01
const MAX_MS = 4102444800000; // 2100-01-01

// ---------- Minimal ZIP reader (stored and deflate entries, no ZIP64) ----------
function readZip(file) {
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > MAX_ZIP_BYTES) throw new Error('Choose a Limitless export .zip under 2 GB.');
  const data = fs.readFileSync(file);
  let eocd = -1;
  for (let i = data.length - 22; i >= Math.max(0, data.length - 65557); i--) if (data.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('This file is not a readable .zip archive.');
  const count = data.readUInt16LE(eocd + 10), dirSize = data.readUInt32LE(eocd + 12), dirOffset = data.readUInt32LE(eocd + 16);
  if (count === 0xffff || dirOffset === 0xffffffff) throw new Error('ZIP64 archives are not supported.');
  if (count > MAX_ENTRIES || dirOffset + dirSize > data.length) throw new Error('The archive directory is invalid.');
  const entries = new Map();
  let total = 0;
  for (let pos = dirOffset, n = 0; n < count; n++) {
    if (data.readUInt32LE(pos) !== 0x02014b50) throw new Error('The archive directory is invalid.');
    const method = data.readUInt16LE(pos + 10), compressed = data.readUInt32LE(pos + 20), size = data.readUInt32LE(pos + 24);
    const nameLength = data.readUInt16LE(pos + 28), extra = data.readUInt16LE(pos + 30), comment = data.readUInt16LE(pos + 32), local = data.readUInt32LE(pos + 42);
    const name = data.subarray(pos + 46, pos + 46 + nameLength).toString('utf8').replace(/\\/g, '/');
    pos += 46 + nameLength + extra + comment;
    if (name.endsWith('/')) continue;
    if (name.split('/').some(part => part === '..') || name.startsWith('/')) throw new Error('The archive contains an unsafe path.');
    if (size > MAX_ENTRY_BYTES || (total += size) > MAX_TOTAL_UNCOMPRESSED) throw new Error('The archive is larger than the importer allows.');
    if (method !== 0 && method !== 8) continue;
    entries.set(name, { method, compressed, size, local });
  }
  return {
    names: () => [...entries.keys()],
    read(name) {
      const entry = entries.get(name);
      if (!entry) return null;
      if (data.readUInt32LE(entry.local) !== 0x04034b50) throw new Error('The archive entry header is invalid.');
      const start = entry.local + 30 + data.readUInt16LE(entry.local + 26) + data.readUInt16LE(entry.local + 28);
      const raw = data.subarray(start, start + entry.compressed);
      const out = entry.method === 0 ? raw : zlib.inflateRawSync(raw, { maxOutputLength: MAX_ENTRY_BYTES });
      if (out.length !== entry.size) throw new Error('An archive entry did not decompress to its recorded size.');
      return out.toString('utf8');
    },
  };
}

// Reads either an export .zip or an already-extracted export folder.
function openExport(location) {
  if (fs.statSync(location).isDirectory()) {
    const files = [];
    const walk = dir => { for (const item of fs.readdirSync(dir, { withFileTypes: true })) { const full = path.join(dir, item.name); if (item.isDirectory()) walk(full); else if (files.length < MAX_ENTRIES) files.push(full); } };
    walk(location);
    const byName = new Map(files.map(f => [path.relative(location, f).split(path.sep).join('/'), f]));
    return { names: () => [...byName.keys()], read: name => { const f = byName.get(name); if (!f) return null; if (fs.statSync(f).size > MAX_ENTRY_BYTES) throw new Error('An export file is too large.'); return fs.readFileSync(f, 'utf8'); } };
  }
  return readZip(location);
}

// ---------- Parsers ----------
const LINE = /^> \[([^\]]{0,40})\]\(#startMs=(\d{1,15})&endMs=(\d{1,15})\): ?(.*)$/;
const validMs = v => Number.isSafeInteger(v) && v >= MIN_MS && v <= MAX_MS;
const stableId = (...parts) => crypto.createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 24);
// Ids hash the path from the lifelogs/, reminders/ or chats/ folder on, so the
// same export unpacked under a different top folder keeps its ids.
const relativeName = (name, folder) => { const m = new RegExp(`(?:^|/)(${folder}/.+)$`).exec(String(name).replace(/\\/g, '/')); return m ? m[1] : String(name); };
const clip = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');

// Lifelog Markdown: "# title", "## section", "> [speaker](#startMs=..&endMs=..): text";
// other non-blank lines continue the previous utterance.
function parseLifelog(markdown, name) {
  let title = '';
  const sections = [];
  let current = null, last = null;
  for (const raw of markdown.split(/\r?\n/)) {
    if (raw.startsWith('# ') && !title) { title = raw.slice(2).trim(); continue; }
    if (raw.startsWith('## ')) { current = { title: raw.slice(3).trim(), lines: [] }; sections.push(current); last = null; continue; }
    const m = LINE.exec(raw);
    if (m) {
      const at = Number(m[2]), end = Number(m[3]);
      if (!validMs(at) || !validMs(end) || end < at) { last = null; continue; }
      if (!current) { current = { title: '', lines: [] }; sections.push(current); }
      last = { at, end, speaker: m[1].trim(), text: m[4] };
      current.lines.push(last);
    } else if (raw.trim() && last && !raw.startsWith('#')) {
      last.text += ' ' + raw.trim();
    }
  }
  const lines = sections.flatMap(s => s.lines);
  if (!lines.length) return null;
  const start = Math.min(...lines.map(l => l.at)), end = Math.max(...lines.map(l => l.end));
  const fallback = path.basename(name, '.md').replace(/^\d{4}-\d{2}-\d{2}_\d{2}h\d{2}m\d{2}s_?/, '').replace(/-/g, ' ');
  return { id: 'lx_' + stableId(relativeName(name, 'lifelogs'), start), source: 'limitless', start, end, title: clip(title || fallback, 300) || 'Untitled conversation', sections: sections.filter(s => s.lines.length) };
}

function parseReminder(json, name) {
  const r = JSON.parse(json);
  const created = Number(r.createdTimeMs);
  if (!validMs(created)) return null;
  const opt = v => (validMs(Number(v)) ? Number(v) : null);
  return {
    id: 'lr_' + stableId(relativeName(name, 'reminders'), created), title: clip(r.title, 500), body: clip(r.messageBody, 20000), status: clip(r.status, 40) || 'suggested',
    createdAt: created, dueAt: opt(r.dueTimeMs), completedAt: opt(r.completedTimeMs),
    sourceStart: opt(r.source?.startTimeMs), sourceEnd: opt(r.source?.endTimeMs), blurb: clip(r.source?.blurb, 2000),
  };
}

function parseChat(json, name) {
  const c = JSON.parse(json);
  const created = Number(c.createdAt);
  if (!validMs(created) || !Array.isArray(c.messages)) return null;
  const messages = c.messages.filter(m => m && typeof m.content === 'string').slice(0, 2000).map(m => ({ role: m.role === 'user' ? 'user' : 'assistant', content: clip(m.content, 100000) }));
  return { id: 'lc_' + stableId(relativeName(name, 'chats'), created), createdAt: created, summary: clip(c.summary, 2000), messages };
}

// ---------- Encrypted month store ----------
// Day and month partitions are computed once at import time and stored with each
// conversation (c.day, c.month), so a later timezone change cannot move them.
// With offsetMinutes (the export's utcOffsetMinutes) the partition uses that fixed
// offset; otherwise the import-time local zone.
const pad = n => String(n).padStart(2, '0');
const dayKey = (ms, offsetMinutes = null) => {
  if (Number.isFinite(offsetMinutes)) { const d = new Date(ms + offsetMinutes * 60000); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; }
  const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const monthKey = (ms, offsetMinutes = null) => dayKey(ms, offsetMinutes).slice(0, 7);
const DAY = /^\d{4}-\d{2}-\d{2}$/, MONTH_FILE = /^(\d{4}-\d{2})\.enc$/;
const hasDay = c => typeof c.day === 'string' && DAY.test(c.day);
const lastDay = month => `${month}-${pad(new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate())}`;
// Gives a stored conversation its fixed partition. A record from before partitions
// were stored keeps the month of the file it was filed under (fileMonth); its day
// comes from this PC's zone, held inside that month (best effort).
const partition = (c, fileMonth) => {
  if (!hasDay(c)) { let day = dayKey(c.start); if (fileMonth && day.slice(0, 7) !== fileMonth) day = day > fileMonth ? lastDay(fileMonth) : fileMonth + '-01'; c.day = day; }
  c.month = c.day.slice(0, 7); return c;
};
const dupKey = (...parts) => parts.join('\u0000');

// utcOffsetMinutes from the export's user/*.json, if any (top level or one level down).
function exportOffset(source, names) {
  for (const name of names.filter(n => /(^|\/)user\/[^/]+\.json$/.test(n))) {
    try {
      const u = JSON.parse(source.read(name));
      for (const o of [u, ...Object.values(u || {})]) {
        const v = o && typeof o === 'object' ? o.utcOffsetMinutes : undefined;
        if (typeof v === 'number' && Number.isInteger(v) && Math.abs(v) <= 18 * 60) return v;
      }
    } catch {}
  }
  return null;
}

// A stored conversation as shown: a copy with stable line keys and the overlay applied.
function applyHistoryEdit(c, e) {
  const sections = c.sections.map((s, si) => ({
    title: e?.sections && Object.hasOwn(e.sections, si) ? e.sections[si] : s.title,
    lines: s.lines.map((l, li) => {
      const key = `${si}:${li}`, x = e?.lines?.[key];
      if (x?.deleted) return null;
      return { ...l, key, ...(typeof x?.text === 'string' ? { text: x.text } : {}), ...(typeof x?.speaker === 'string' ? { speaker: x.speaker } : {}) };
    }).filter(Boolean),
  }));
  const out = { ...c, sections };
  if (e) { if (typeof e.title === 'string' && e.title) out.title = e.title; if (typeof e.summary === 'string' && e.summary) out.summary = e.summary; out.edited = true; }
  return out;
}

class HistoryStore {
  constructor(root, key) { this.dir = path.join(root, 'history'); this.key = key; this.cache = new Map(); this.summaryCache = undefined; }
  file(name) { return path.join(this.dir, name + '.enc'); }
  readJson(name, fallback) {
    try { return JSON.parse(decrypt(fs.readFileSync(this.file(name)), this.key, HISTORY_AAD).toString('utf8')); }
    catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
  }
  writeJson(name, value) { atomicWrite(this.file(name), encrypt(Buffer.from(JSON.stringify(value)), this.key, HISTORY_AAD)); }
  monthFiles() { try { return fs.readdirSync(this.dir).map(f => MONTH_FILE.exec(f)?.[1]).filter(Boolean).sort(); } catch (e) { if (e.code === 'ENOENT') return []; throw e; } }
  month(key) {
    if (!/^\d{4}-\d{2}$/.test(key)) throw new Error('Invalid month.');
    if (this.cache.has(key)) { const v = this.cache.get(key); this.cache.delete(key); this.cache.set(key, v); return v; }
    const value = this.readJson(key, { version: 1, conversations: [] });
    value.conversations.forEach(c => partition(c, key));
    this.cache.set(key, value);
    while (this.cache.size > 4) this.cache.delete(this.cache.keys().next().value);
    return value;
  }
  // Counts derived from the month files themselves.
  countDays(conversations) {
    const days = {}, months = {};
    for (const c of conversations) { days[c.day] = (days[c.day] || 0) + 1; months[c.month] = (months[c.month] || 0) + 1; }
    return { days, months, conversations: conversations.length };
  }
  // Every stored conversation, one per id. An import that stopped between writing
  // a moved record's new month and removing its old one leaves two copies: the
  // copy in the most recently written file wins. Also returns each file's records
  // and the records that already had a stored day before partition().
  readAll() {
    const files = this.monthFiles(), all = new Map(), lists = new Map(), stored = new WeakSet();
    const mtime = key => { try { return fs.statSync(this.file(key)).mtimeMs; } catch { return 0; } };
    for (const key of [...files].sort((a, b) => mtime(a) - mtime(b) || a.localeCompare(b))) {
      const list = this.readJson(key, { conversations: [] }).conversations;
      lists.set(key, list);
      for (const c of list) { if (hasDay(c)) stored.add(c); all.set(c.id, partition(c, key)); }
    }
    return { files, all, lists, stored };
  }
  rebuildIndex(previous) {
    const { all, lists } = this.readAll();
    // Outside an import, drop the losing copies so the files match the index again.
    if (!this.importing) for (const [key, list] of lists) {
      const keep = list.filter(c => all.get(c.id) === c);
      if (keep.length === list.length) continue;
      if (keep.length) this.writeJson(key, { version: 1, conversations: keep }); else fs.rmSync(this.file(key), { force: true });
      this.cache.delete(key);
    }
    return { version: 1, ...(previous || {}), ...this.countDays([...all.values()]), reminders: this.reminders().length, chats: this.chats().length, importedAt: previous?.importedAt || null, dirty: false };
  }
  // The index is rebuilt when it is missing while month files exist, was left
  // mid-import, or lists different months than are on disk; outside an import the
  // rebuilt index is saved so the next start does not rebuild it again.
  summary() {
    if (this.summaryCache === undefined) {
      const index = this.readJson('index', null), files = this.monthFiles();
      const stale = index ? index.dirty || files.join() !== Object.keys(index.months || {}).sort().join() : files.length > 0;
      this.summaryCache = stale ? this.rebuildIndex(index) : index;
      if (stale && !this.importing) this.writeJson('index', this.summaryCache);
    }
    return this.summaryCache;
  }
  // Conversations for one stored calendar day, newest first, with the person's
  // edits applied. Every line carries a stable key (section:line) to edit it by.
  day(date) {
    if (!DAY.test(date)) throw new Error('Invalid day.');
    const index = this.summary();
    if (!index?.days?.[date]) return [];
    const edits = this.edits().conversations;
    return this.month(date.slice(0, 7)).conversations.filter(c => c.day === date).sort((a, b) => b.start - a.start)
      .map(c => applyHistoryEdit(c, edits[c.id]));
  }
  // Edits to imported conversations live in their own encrypted file, never in
  // the month files an import rewrites, so re-importing keeps them.
  edits() {
    const value = this.readJson('edits', { version: 1, conversations: {} });
    if (!value.conversations || typeof value.conversations !== 'object') value.conversations = {};
    return value;
  }
  // Merges one validated edit ({title?, summary?, sections:[{ref,title}], lines:[{ref,text?,speaker?,deleted?}]})
  // into the overlay of an imported conversation on the given day. Returns the previous overlay entry.
  editConversation(id, date, edit) {
    if (typeof id !== 'string' || !/^lx_[A-Za-z0-9_]{1,64}$/.test(id)) throw new Error('This conversation can no longer be found.');
    const c = this.day(date).find(x => x.id === id);
    if (!c) throw new Error('This conversation can no longer be found.');
    const value = this.edits(), prior = value.conversations[id] ? structuredClone(value.conversations[id]) : null;
    const next = structuredClone(prior || { lines: {}, sections: {} });
    next.lines = next.lines || {}; next.sections = next.sections || {};
    const keys = new Set(c.sections.flatMap(s => s.lines.map(l => l.key)));
    if (edit.title !== undefined) next.title = edit.title;
    if (edit.summary !== undefined) next.summary = edit.summary;
    for (const s of edit.sections || []) { const i = Number(s.ref?.section); if (!Number.isInteger(i) || i < 0 || i >= c.sections.length) throw new Error('A section changed since Captures was opened.'); next.sections[i] = s.title; }
    for (const l of edit.lines || []) {
      const key = l.ref?.key;
      if (typeof key !== 'string' || !keys.has(key)) throw new Error('A line changed since Captures was opened. Reopen it and try again.');
      const line = { ...(next.lines[key] || {}) };
      if (l.deleted) line.deleted = true;
      if (l.text !== undefined && !l.deleted) line.text = l.text;
      if (l.speaker !== undefined && !l.deleted) line.speaker = l.speaker;
      next.lines[key] = line;
    }
    next.editedAt = new Date().toISOString();
    value.conversations[id] = next;
    this.writeJson('edits', value);
    return prior;
  }
  // Puts back an overlay entry returned by editConversation (undo).
  restoreEdit(id, prior) {
    const value = this.edits();
    if (prior) value.conversations[id] = prior; else delete value.conversations[id];
    this.writeJson('edits', value);
  }
  reminders() { return this.readJson('reminders', { reminders: [] }).reminders; }
  chats() { return this.readJson('chats', { chats: [] }).chats; }

  // Merges an export into the store; re-importing the same export is idempotent.
  async importExport(location, progress = () => {}) {
    this.importing = true;
    try { return await this.runImport(location, progress); } finally { this.importing = false; }
  }
  async runImport(location, progress) {
    const source = openExport(location);
    const names = source.names();
    const lifelogs = names.filter(n => /(^|\/)lifelogs\/.+\.md$/.test(n));
    const reminderFiles = names.filter(n => /(^|\/)reminders\/[^/]+\.json$/.test(n));
    const chatFiles = names.filter(n => /(^|\/)chats\/.+\.json$/.test(n));
    if (!lifelogs.length && !reminderFiles.length && !chatFiles.length) throw new Error('No Limitless lifelogs, reminders or chats were found in this export.');
    // The export records one fixed UTC offset. When this PC is in that same zone,
    // use the local zone instead: it follows daylight saving, a fixed offset does
    // not. A fixed offset is only used when importing in a different zone.
    const exported = exportOffset(source, names), year = new Date().getFullYear();
    const sameZone = exported !== null && [0, 6].some(m => -new Date(year, m, 1).getTimezoneOffset() === exported);
    const offset = sameZone ? null : exported;
    const incoming = new Map();
    let skipped = 0;
    for (let i = 0; i < lifelogs.length; i++) {
      try {
        const c = parseLifelog(source.read(lifelogs[i]), lifelogs[i]);
        if (!c) skipped++; else { c.day = dayKey(c.start, offset); c.month = c.day.slice(0, 7); incoming.set(c.id, c); }
      } catch { skipped++; }
      if (i % 250 === 0) { progress({ phase: 'conversations', done: i, total: lifelogs.length }); await new Promise(r => setImmediate(r)); }
    }
    // Load every month so a conversation is merged by id wherever it was filed.
    const { files, all, lists, stored } = this.readAll(), renamed = new Map();
    // Records imported before ids were folder-relative: same start and title.
    const byStart = new Map([...incoming.values()].map(c => [dupKey(c.start, c.title), c.id]));
    for (const [id, c] of all) { const match = byStart.get(dupKey(c.start, c.title)); if (match && match !== id && !incoming.has(id)) { all.delete(id); renamed.set(id, match); if (!all.has(match)) all.set(match, c); } }
    // Edits follow a record whose id changed; edits are never replaced by an import.
    if (renamed.size) {
      const edits = this.edits(); let moved = false;
      for (const [from, to] of renamed) if (edits.conversations[from] && !edits.conversations[to]) { edits.conversations[to] = edits.conversations[from]; delete edits.conversations[from]; moved = true; }
      if (moved) this.writeJson('edits', edits);
    }
    // Only a partition that was actually stored is kept; a record from before
    // partitions were stored takes the day computed for this import.
    for (const [id, c] of incoming) { const prior = all.get(id); if (prior && stored.has(prior)) { c.day = prior.day; c.month = prior.month; } all.set(id, c); }
    const grouped = new Map();
    for (const c of all.values()) { if (!grouped.has(c.month)) grouped.set(c.month, []); grouped.get(c.month).push(c); }
    const previous = this.summary() || {};
    const index = { version: 1, reminders: previous.reminders || 0, chats: previous.chats || 0, importedAt: previous.importedAt || null, ...this.countDays([...all.values()]) };
    this.writeJson('index', { ...previous, dirty: true });
    this.cache.clear(); this.summaryCache = undefined;
    // A month file that is no longer needed is removed as soon as every month its
    // records moved to has been written, so a stop part-way leaves no copy behind.
    const written = new Set(), dest = id => (all.get(id) || all.get(renamed.get(id)))?.month;
    const obsolete = new Map(files.filter(key => !grouped.has(key)).map(key => [key, new Set(lists.get(key).map(c => dest(c.id)).filter(Boolean))]));
    const prune = () => { for (const [key, months] of obsolete) if ([...months].every(m => written.has(m))) { fs.rmSync(this.file(key), { force: true }); this.cache.delete(key); obsolete.delete(key); } };
    prune();
    for (const [key, list] of grouped) {
      const conversations = list.sort((a, b) => a.start - b.start);
      this.writeJson(key, { version: 1, conversations });
      // A day read while the import yields must see the new month, never a stale copy.
      this.cache.set(key, { version: 1, conversations });
      while (this.cache.size > 4) this.cache.delete(this.cache.keys().next().value);
      written.add(key); prune();
      await new Promise(r => setImmediate(r));
    }
    this.writeJson('index', index);
    this.summaryCache = index;
    progress({ phase: 'reminders', done: 0, total: reminderFiles.length });
    const reminders = new Map(this.reminders().map(r => [r.id, r]));
    const newReminders = [];
    for (const name of reminderFiles) { try { const r = parseReminder(source.read(name), name); if (r) newReminders.push(r); else skipped++; } catch { skipped++; } }
    const reminderKeys = new Set(newReminders.map(r => dupKey(r.createdAt, r.title))), reminderIds = new Set(newReminders.map(r => r.id));
    // Old full-path ids are replaced; reminderIdMap ({oldId: newId}) lets the caller move statuses kept under an old id.
    const reminderNewId = new Map(newReminders.map(r => [dupKey(r.createdAt, r.title), r.id])), reminderIdMap = {};
    for (const [id, r] of reminders) if (!reminderIds.has(id) && reminderKeys.has(dupKey(r.createdAt, r.title))) { reminders.delete(id); reminderIdMap[id] = reminderNewId.get(dupKey(r.createdAt, r.title)); }
    for (const r of newReminders) reminders.set(r.id, r);
    this.writeJson('reminders', { version: 1, reminders: [...reminders.values()].sort((a, b) => b.createdAt - a.createdAt) });
    progress({ phase: 'chats', done: 0, total: chatFiles.length });
    const chats = new Map(this.chats().map(c => [c.id, c]));
    const newChats = [];
    for (const name of chatFiles) { try { const c = parseChat(source.read(name), name); if (c) newChats.push(c); else skipped++; } catch { skipped++; } }
    const chatKeys = new Set(newChats.map(c => dupKey(c.createdAt, c.summary))), chatIds = new Set(newChats.map(c => c.id));
    for (const [id, c] of chats) if (!chatIds.has(id) && chatKeys.has(dupKey(c.createdAt, c.summary))) chats.delete(id);
    for (const c of newChats) chats.set(c.id, c);
    this.writeJson('chats', { version: 1, chats: [...chats.values()].sort((a, b) => b.createdAt - a.createdAt) });
    index.reminders = reminders.size; index.chats = chats.size;
    index.importedAt = new Date().toISOString();
    this.writeJson('index', index);
    this.summaryCache = index;
    return { conversations: index.conversations, reminders: reminders.size, chats: chats.size, skipped, newConversations: incoming.size, reminderIdMap };
  }
}

module.exports = { HistoryStore, applyHistoryEdit, parseLifelog, parseReminder, parseChat, readZip, openExport, dayKey, monthKey, HISTORY_AAD };
