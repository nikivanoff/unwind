'use strict';
const { applyHistoryEdit } = require('./history.cjs');
// Find anything: one in-memory index over Lifelog conversations (built from
// recordings) and imported Limitless history (conversations, reminders, Ask
// chats). Nothing here is ever written to disk. The core is reusable: the Ask
// chat and the local MCP server call search(), getConversation() and getDay().
//
// Ranking: documents matching more distinct query words first, then BM25 (title
// words weigh 3x), with a boost when one line holds the words as an exact phrase;
// the last query word also matches as a prefix while typing ("kilim" finds
// Kilimanjaro); newer first on ties. Each result points at its best line (wall
// time, and for recordings the session and offset to play from).
//
// Memory: every document keeps its words as one Uint32Array of term numbers
// with line boundaries, and postings are typed arrays (doc number, weighted tf),
// so ~10k conversations / 540k lines index in ~1/10 of what Maps would need.
// Lines, phrases and speaker filters are resolved by scanning only the
// candidate documents' term arrays at query time.

const K1 = 1.2, B = 0.75, TITLE_WEIGHT = 3, PREFIX_LIMIT = 40, PHRASE_POOL = 200, SCAN_LIMIT = 4000, SNIPPET = 220;
const SOURCES = ['pendant', 'pc', 'import', 'limitless', 'reminder', 'chat'];
const SEG_TITLE = 0, SEG_EXTRA = 1, SEG_LINES = 2; // token segments: title, notes, then one per line

// ---------- Text ----------
function normalize(text) {
  return String(text || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[‘’ʼ`]/g, "'");
}
function words(text) { return normalize(text).replace(/'/g, '').match(/[a-z0-9]+/g) || []; }
const VOWEL = /[aeiouy]/;
function undouble(w) { return /([bdfgklmnprt])\1$/.test(w) ? w.slice(0, -1) : w; }
// Light English stemming: plurals, -ing/-ed and a silent final e, so
// "challenges" finds "challenge" and "biking" finds "bike". Numbers stay as typed.
function stem(w) {
  if (w.length <= 3 || /^\d/.test(w)) return w;
  if (w.endsWith('ies') && w.length > 4) return w.slice(0, -3) + 'y';
  if (w.endsWith('sses')) return w.slice(0, -2);
  if (w.endsWith('s') && !/(ss|us|is)$/.test(w)) w = w.slice(0, -1);
  if (w.endsWith('ing') && w.length > 5 && VOWEL.test(w.slice(0, -3))) w = undouble(w.slice(0, -3));
  else if (w.endsWith('ed') && w.length > 4 && VOWEL.test(w.slice(0, -2))) w = undouble(w.slice(0, -2));
  if (w.length > 3 && w.endsWith('e') && !w.endsWith('ee')) w = w.slice(0, -1);
  return w;
}
function terms(text) { return words(text).map(stem); }
function hashText(parts) { let h = 2166136261; for (const part of parts) { const s = String(part ?? ''); for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } h ^= 31; } return (h >>> 0).toString(36); }

const pad = n => String(n).padStart(2, '0');
function dayKey(ms) { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
function toMs(value, end) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) { const [y, m, d] = value.split('-').map(Number); return end ? new Date(y, m - 1, d + 1).getTime() - 1 : new Date(y, m - 1, d).getTime(); }
  if (typeof value === 'string') { const t = Date.parse(value); if (Number.isFinite(t)) return t; }
  return null;
}
const speakerGroup = s => (s === 'You' ? 'You' : s ? 'Others' : '');

// ---------- Documents (plain source records) ----------
// { key, kind, id, title, start, end, day, sources:Set, extra:[text], lines:[{text, at, offset?, sessionId?, speaker?}] }
function conversationDoc(c, sessionsById) {
  const sources = new Set();
  for (const span of c.spans || []) { const s = sessionsById.get(span.sessionId); sources.add(s?.source === 'pc' ? 'pc' : s?.source === 'import' ? 'import' : 'pendant'); }
  if (!sources.size) sources.add('pendant');
  const lines = (c.lines || []).map(l => ({ text: String(l.text || ''), at: l.at, offset: l.offset, sessionId: l.sessionId, speaker: l.speaker }));
  const extra = [c.summary || '', ...(c.actionItems || []).map(a => a?.text || ''), ...(c.lines || []).map(l => l.section || '')].filter(Boolean);
  return { key: 'c:' + c.id, kind: 'conversation', id: c.id, title: c.title || 'Untitled conversation', start: c.start, end: c.end, day: dayKey(c.start), sources, lines, extra, summary: c.summary || '',
    sig: hashText([c.title, c.summary, c.start, c.end, ...(c.actionItems || []).map(a => a?.text), ...(c.lines || []).flatMap(l => [l.text, l.at, l.speaker, l.section, l.sessionId, l.offset])]) };
}
function limitlessDoc(c) {
  const lines = [], extra = [];
  for (const section of c.sections || []) { if (section.title) extra.push(section.title); for (const l of section.lines || []) lines.push({ text: String(l.text || ''), at: l.at, speaker: l.speaker }); }
  return { key: 'l:' + c.id, kind: 'limitless', id: c.id, title: c.title || 'Untitled conversation', start: c.start, end: c.end, day: c.day || dayKey(c.start), sources: new Set(['limitless']), lines, extra };
}
function reminderDoc(r) {
  const at = Number.isFinite(r.sourceStart) ? r.sourceStart : r.createdAt;
  return { key: 'r:' + r.id, kind: 'reminder', id: r.id, title: r.title || 'Reminder', start: at, end: at, day: dayKey(at), sources: new Set(['reminder']),
    lines: [r.body, r.blurb].filter(Boolean).map(text => ({ text: String(text), at })), extra: [], status: r.status, dueAt: r.dueAt ?? null };
}
function chatDoc(c) {
  const first = (c.messages || []).find(m => m.role === 'user')?.content || '';
  return { key: 'a:' + c.id, kind: 'chat', id: c.id, title: c.summary || String(first).slice(0, 120) || 'Ask chat', start: c.createdAt, end: c.createdAt, day: dayKey(c.createdAt), sources: new Set(['chat']),
    lines: (c.messages || []).map(m => ({ text: String(m.content || ''), at: c.createdAt, speaker: m.role === 'user' ? 'You' : 'Limitless' })), extra: [] };
}

// Growable typed postings list for one term.
class Postings {
  constructor() { this.docs = new Uint32Array(4); this.tfs = new Uint16Array(4); this.n = 0; }
  push(doc, tf) {
    if (this.n === this.docs.length) { const d = new Uint32Array(this.n * 2); d.set(this.docs); this.docs = d; const t = new Uint16Array(this.n * 2); t.set(this.tfs); this.tfs = t; }
    this.docs[this.n] = doc; this.tfs[this.n] = Math.min(65535, tf); this.n++;
  }
}

class SearchIndex {
  // sources: { conversations(): Conversation[], sessions(): Session[], history(): HistoryStore|null }
  constructor(sources = {}) {
    this.sources = sources;
    this.reset();
    this.lastConversations = null; this.historySig = null; this.building = null; this.progress = null;
  }
  reset() {
    this.docs = []; this.byKey = new Map(); this.dead = 0; this.live = 0; this.totalLength = 0;
    this.termIds = new Map(); this.termText = []; this.post = []; this.df = []; this.vocab = null;
  }

  // ---- mutation ----
  termId(term) {
    let id = this.termIds.get(term);
    if (id === undefined) { id = this.termText.length; this.termIds.set(term, id); this.termText.push(term); this.post.push(new Postings()); this.df.push(0); this.vocab = null; }
    return id;
  }
  add(source) {
    this.remove(source.key);
    const toks = [], starts = [];
    const segment = text => { starts.push(toks.length); for (const t of terms(text)) toks.push(this.termId(t)); };
    segment(source.title);
    starts.push(toks.length); for (const text of source.extra) for (const t of terms(text)) toks.push(this.termId(t));
    for (const line of source.lines) segment(line.text);
    starts.push(toks.length);
    const titleEnd = starts[1], tf = new Map();
    for (let p = 0; p < toks.length; p++) tf.set(toks[p], (tf.get(toks[p]) || 0) + (p < titleEnd ? TITLE_WEIGHT : 1));
    const hasOffsets = source.lines.some(l => l.sessionId);
    const doc = { key: source.key, kind: source.kind, id: source.id, title: source.title, start: source.start, end: source.end, day: source.day, sources: source.sources,
      extra: source.extra, summary: source.summary || '', sig: source.sig, status: source.status, dueAt: source.dueAt,
      texts: source.lines.map(l => l.text), ats: Float64Array.from(source.lines, l => (Number.isFinite(l.at) ? l.at : source.start)),
      speakers: source.lines.some(l => l.speaker) ? source.lines.map(l => l.speaker || '') : null,
      sessionIds: hasOffsets ? source.lines.map(l => l.sessionId || '') : null, offsets: hasOffsets ? Float64Array.from(source.lines, l => (Number.isFinite(l.offset) ? l.offset : 0)) : null,
      toks: Uint32Array.from(toks), starts: Uint32Array.from(starts), distinct: tf.size, length: toks.length };
    const idx = this.docs.length;
    this.docs.push(doc);
    for (const [term, count] of tf) { this.post[term].push(idx, count); this.df[term]++; }
    this.byKey.set(doc.key, idx); this.live++; this.totalLength += doc.length;
  }
  remove(key) {
    const idx = this.byKey.get(key);
    if (idx === undefined) return false;
    const doc = this.docs[idx];
    for (const term of new Set(doc.toks)) if (--this.df[term] === 0) this.vocab = null;
    this.docs[idx] = null; this.byKey.delete(key); this.live--; this.totalLength -= doc.length; this.dead++;
    if (this.dead > 2000 && this.dead > this.live) this.compact();
    return true;
  }
  // Drops postings of removed documents by renumbering the live ones.
  compact() {
    const live = this.docs.filter(Boolean);
    const remap = new Map(); live.forEach((doc, i) => remap.set(this.byKey.get(doc.key), i));
    for (const p of this.post) {
      let w = 0;
      for (let k = 0; k < p.n; k++) { const to = remap.get(p.docs[k]); if (to === undefined) continue; p.docs[w] = to; p.tfs[w] = p.tfs[k]; w++; }
      p.n = w;
    }
    this.docs = live; this.byKey = new Map(live.map((doc, i) => [doc.key, i])); this.dead = 0; this.vocab = null;
  }

  // ---- keeping up with the library ----
  // Recording conversations: only changed ones are re-indexed (Lifelog rebuilds
  // its list when recordings, transcripts, titles or AI results change).
  syncConversations(list = [], sessions = []) {
    if (list === this.lastConversations) return false;
    this.lastConversations = list;
    const sessionsById = new Map((sessions || []).map(s => [s.id, s]));
    const seen = new Set();
    let changed = 0;
    for (const c of list) {
      if (!c?.id) continue;
      const doc = conversationDoc(c, sessionsById); seen.add(doc.key);
      const idx = this.byKey.get(doc.key);
      if (idx !== undefined && this.docs[idx].sig === doc.sig) continue;
      this.add(doc); changed++;
    }
    for (const key of [...this.byKey.keys()]) if (key.startsWith('c:') && !seen.has(key)) { this.remove(key); changed++; }
    return changed > 0;
  }
  historySignature(history) {
    try {
      const s = history?.summary(); if (!s) return '';
      // Lifelog edits of imported conversations live in an overlay: include its
      // newest edit so an edit (or its undo) re-indexes the history.
      const edits = Object.values(history.edits?.()?.conversations || {});
      const stamp = edits.length + ':' + edits.map(e => e?.editedAt || '').sort().pop();
      return JSON.stringify([s.importedAt || '', s.conversations || 0, s.reminders || 0, s.chats || 0, stamp]);
    } catch { return ''; }
  }
  // Imported history changes only when an export is imported: re-read it then,
  // in slices that yield to the event loop so the window stays responsive.
  async syncHistory(history, sliceSize = 150) {
    const sig = this.historySignature(history);
    if (sig === this.historySig) return false;
    const sources = [];
    if (history && sig) {
      const { all } = history.readAll();
      const edits = history.edits?.()?.conversations || {};
      for (const c of all.values()) sources.push(limitlessDoc(edits[c.id] ? applyHistoryEdit(c, edits[c.id]) : c));
      for (const r of history.reminders() || []) if (r?.id) sources.push(reminderDoc(r));
      for (const c of history.chats() || []) if (c?.id) sources.push(chatDoc(c));
    }
    const keep = new Set(sources.map(d => d.key));
    for (const key of [...this.byKey.keys()]) if (/^[lra]:/.test(key) && !keep.has(key)) this.remove(key);
    this.progress = { done: 0, total: sources.length };
    for (let i = 0; i < sources.length; i++) {
      this.add(sources[i]); sources[i] = null;
      if ((i + 1) % sliceSize === 0) { this.progress.done = i + 1; await new Promise(r => setImmediate(r)); }
    }
    if (this.dead) this.compact();
    this.progress = null; this.historySig = sig;
    return true;
  }
  // Brings the index up to date; history is (re)built in the background.
  refresh() {
    this.syncConversations(this.sources.conversations?.() || [], this.sources.sessions?.() || []);
    const history = this.sources.history?.();
    if (!this.building && this.historySignature(history) !== this.historySig) {
      this.building = this.syncHistory(history).catch(() => false).finally(() => { this.building = null; });
    }
    return this.building;
  }
  ready() { this.refresh(); return this.building || Promise.resolve(false); }
  status() { return { documents: this.live, indexing: this.progress ? { ...this.progress } : null }; }

  // ---- query ----
  sortedVocab() { if (!this.vocab) this.vocab = this.termText.map((t, id) => [t, id]).filter(([, id]) => this.df[id] > 0).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)); return this.vocab; }
  expand(prefix) {
    const vocab = this.sortedVocab();
    let lo = 0, hi = vocab.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (vocab[mid][0] < prefix) lo = mid + 1; else hi = mid; }
    const out = [];
    for (let i = lo; i < vocab.length && vocab[i][0].startsWith(prefix); i++) out.push(vocab[i][1]);
    if (out.length > PREFIX_LIMIT) out.sort((a, b) => this.df[b] - this.df[a]).length = PREFIX_LIMIT;
    return out;
  }
  parse(query) {
    const raw = String(query || '');
    const quotedWords = [...raw.matchAll(/"([^"]+)"/g)].map(m => terms(m[1])).filter(p => p.length);
    const plain = words(raw);
    const endsWithSpace = /\s$/.test(raw) || /"\s*$/.test(raw);
    const groups = [];
    plain.forEach((w, i) => {
      const s = stem(w), last = i === plain.length - 1 && !endsWithSpace && w.length >= 2 && !/^\d+$/.test(w);
      if (groups.some(g => g.stem === s)) return;
      const options = new Map();
      const exact = this.termIds.get(s); if (exact !== undefined) options.set(exact, 1);
      if (last) for (const id of this.expand(w)) if (!options.has(id)) options.set(id, 0.85);
      groups.push({ word: w, stem: s, options, prefix: last ? w : null });
    });
    const ids = list => list.map(t => this.termIds.get(t));
    const byStem = new Map(groups.map(g => [g.stem, g.options]));
    return { groups, phrases: quotedWords.map(ids), phrase: plain.length >= 2 ? plain.map(w => byStem.get(stem(w))) : null, quotedWords };
  }
  passes(doc, f) {
    if (f.sources && !f.sources.some(s => doc.sources.has(s))) return false;
    if (f.from !== null && doc.end < f.from) return false;
    if (f.to !== null && doc.start > f.to) return false;
    return true;
  }
  filters(input = {}) {
    const sources = Array.isArray(input?.sources) ? input.sources.filter(s => SOURCES.includes(s)) : null;
    const speaker = input?.speaker === 'You' || input?.speaker === 'Others' ? input.speaker : null;
    return { sources: sources && sources.length ? sources : null, speaker, from: toMs(input?.from, false), to: toMs(input?.to, true) };
  }
  search(query, { filters = {}, limit = 50, offset = 0 } = {}) {
    const started = process.hrtime.bigint();
    this.refresh();
    const q = this.parse(query), f = this.filters(filters);
    const done = (results, total, approximate) => ({ results, total, approximate, ...this.status(), ms: Number(process.hrtime.bigint() - started) / 1e6 });
    if (!q.groups.length) return done([], 0, false);
    if (q.phrases.some(p => p.some(id => id === undefined))) return done([], 0, false);
    const N = Math.max(1, this.live), avg = this.totalLength / N || 1;
    const score = new Float64Array(this.docs.length), cover = new Uint8Array(this.docs.length), touched = [];
    q.groups.forEach(g => {
      const best = new Map();
      for (const [term, weight] of g.options) {
        const p = this.post[term], df = this.df[term]; if (!df) continue;
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        for (let k = 0; k < p.n; k++) {
          const idx = p.docs[k], doc = this.docs[idx]; if (!doc) continue;
          const tf = p.tfs[k], s = weight * idf * (tf * (K1 + 1)) / (tf + K1 * (1 - B + B * doc.length / avg));
          if (s > (best.get(idx) || 0)) best.set(idx, s);
        }
      }
      for (const [idx, s] of best) { if (!cover[idx]) touched.push(idx); cover[idx]++; score[idx] += s; }
    });
    let candidates = touched.filter(idx => this.passes(this.docs[idx], f));
    if (q.phrases.length) { // quoted phrases: only documents holding every quoted word can match
      const required = [...new Set(q.phrases.flat())], has = new Uint8Array(this.docs.length);
      for (const term of required) { const p = this.post[term]; for (let k = 0; k < p.n; k++) has[p.docs[k]]++; }
      candidates = candidates.filter(idx => has[idx] === required.length);
    }
    candidates.sort((a, b) => cover[b] - cover[a] || score[b] - score[a] || this.docs[b].start - this.docs[a].start);
    const strict = q.phrases.length > 0 || !!f.speaker;
    const want = offset + limit, results = [];
    let scanned = 0;
    for (const idx of candidates) {
      if (scanned >= Math.max(PHRASE_POOL, want) && (!strict || results.length >= want)) break;
      if (scanned >= SCAN_LIMIT) break;
      scanned++;
      const hit = this.bestLine(this.docs[idx], q, f);
      if (!hit) continue;
      results.push({ idx, hit, rank: score[idx] + (hit.phrase ? 2 + score[idx] * 0.5 : 0) });
    }
    results.sort((a, b) => cover[b.idx] - cover[a.idx] || b.rank - a.rank || this.docs[b.idx].start - this.docs[a.idx].start);
    const all = scanned === candidates.length;
    const total = all || !strict ? (strict ? results.length : candidates.length) : results.length;
    return done(results.slice(offset, want).map(r => this.result(this.docs[r.idx], r.hit, cover[r.idx], q)), total, !all && strict);
  }
  // The segment (line, title or notes) with the most query words, exact phrase
  // first. Null when a quoted phrase or the speaker filter is not met.
  bestLine(doc, q, f) {
    const member = new Map(); // term -> bitmask of groups
    q.groups.forEach((g, gi) => { for (const term of g.options.keys()) member.set(term, (member.get(term) || 0) | (1 << Math.min(gi, 30))); });
    const { toks, starts } = doc, segments = starts.length - 1;
    const lineOk = seg => seg >= SEG_LINES && (!f.speaker || speakerGroup(doc.speakers?.[seg - SEG_LINES]) === f.speaker);
    const runAt = (p, end, seq) => { if (p + seq.length > end) return false; for (let j = 0; j < seq.length; j++) { const want = seq[j], got = toks[p + j]; if (want instanceof Map ? !want.has(got) : got !== want) return false; } return true; };
    const holds = (seg, seq) => { for (let p = starts[seg], end = starts[seg + 1]; p < end; p++) if (runAt(p, end, seq)) return true; return false; };
    let best = -1, bestBits = 0, bestPhrase = false, extraHit = false, titleHit = false;
    for (let seg = 0; seg < segments; seg++) {
      let bits = 0;
      for (let p = starts[seg], end = starts[seg + 1]; p < end; p++) { const m = member.get(toks[p]); if (m) bits |= m; }
      if (!bits) continue;
      if (seg === SEG_TITLE) { titleHit = true; continue; }
      if (seg === SEG_EXTRA) { extraHit = true; continue; }
      if (!lineOk(seg)) continue;
      if (q.phrases.length && !q.phrases.every(seq => holds(seg, seq))) continue;
      const phrase = !!q.phrase && holds(seg, q.phrase);
      const count = popcount(bits);
      if (best < 0 || (phrase && !bestPhrase) || (phrase === bestPhrase && count > popcount(bestBits))) { best = seg; bestBits = bits; bestPhrase = phrase; }
    }
    if (best >= 0) return { line: best - SEG_LINES, phrase: bestPhrase || q.phrases.length > 0 };
    if (f.speaker) return null;
    if (q.phrases.length) {
      if (q.phrases.every(seq => holds(SEG_TITLE, seq))) return { line: doc.texts.length ? 0 : -1, phrase: true, title: true };
      if (q.phrases.every(seq => holds(SEG_EXTRA, seq))) return { line: -2, phrase: true };
      return null;
    }
    if (extraHit && !titleHit) return { line: -2, phrase: false };
    return { line: doc.texts.length ? 0 : -1, phrase: false, title: titleHit };
  }
  result(doc, hit, coverage, q) {
    const i = hit.line;
    const text = i >= 0 ? doc.texts[i] : i === -2 ? (doc.extra.find(t => highlights(t, q).length) || doc.extra[0] || doc.title) : doc.title;
    const snippet = makeSnippet(text, q);
    const out = { kind: doc.kind, id: doc.id, conversationId: doc.kind === 'conversation' || doc.kind === 'limitless' ? doc.id : null, title: doc.title, titleHighlights: highlights(doc.title, q),
      start: doc.start, end: doc.end, day: doc.day, sources: [...doc.sources], at: i >= 0 ? doc.ats[i] : doc.start, line: i, speaker: (i >= 0 && doc.speakers?.[i]) || null,
      snippet: snippet.text, highlights: snippet.highlights, matched: coverage, of: q.groups.length, phrase: !!hit.phrase };
    if (i >= 0 && doc.sessionIds?.[i]) { out.sessionId = doc.sessionIds[i]; out.offset = doc.offsets[i]; }
    if (doc.kind === 'reminder') { out.status = doc.status; out.dueAt = doc.dueAt; }
    return out;
  }

  // A result for a document found by meaning (no typed word needs to match): the
  // given line (or the first one), with any words of the query that do occur marked.
  resultAt(key, line, query = '') {
    const idx = this.byKey.get(key); if (idx === undefined) return null;
    const doc = this.docs[idx], q = this.parse(query);
    const i = Number.isInteger(line) && line >= 0 && line < doc.texts.length ? line : doc.texts.length ? 0 : -1;
    return this.result(doc, { line: line === -2 && doc.extra.length ? -2 : i, phrase: false }, 0, q);
  }

  // ---- reading (for Ask and the MCP server) ----
  getConversation(id) {
    this.refresh();
    const idx = ['c:', 'l:', 'r:', 'a:'].map(p => this.byKey.get(p + id)).find(i => i !== undefined);
    if (idx === undefined) return null;
    const doc = this.docs[idx];
    return { kind: doc.kind, id: doc.id, title: doc.title, start: doc.start, end: doc.end, day: doc.day, sources: [...doc.sources],
      ...(doc.summary ? { summary: doc.summary } : {}), ...(doc.kind === 'reminder' ? { status: doc.status, dueAt: doc.dueAt } : {}),
      notes: doc.extra.slice(),
      lines: doc.texts.map((text, i) => ({ at: doc.ats[i], text, ...(doc.speakers?.[i] ? { speaker: doc.speakers[i] } : {}), ...(doc.sessionIds?.[i] ? { sessionId: doc.sessionIds[i], offset: doc.offsets[i] } : {}) })) };
  }
  getDay(date) {
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Day must be YYYY-MM-DD.');
    this.refresh();
    const out = [];
    for (const doc of this.docs) if (doc && doc.day === date) out.push(this.getConversation(doc.id));
    return out.sort((a, b) => a.start - b.start);
  }
}

function popcount(n) { let c = 0; while (n) { n &= n - 1; c++; } return c; }
// Character ranges of words in `text` that match the query (exact stem, the last word's prefix, or a quoted word).
function highlights(text, q) {
  const out = []; const re = /[A-Za-z0-9À-ɏ'’]+/g; let m;
  const stems = new Set(q.groups.map(g => g.stem).concat(q.quotedWords.flat()));
  const prefix = q.groups.at(-1)?.prefix;
  while ((m = re.exec(text))) {
    const w = words(m[0])[0]; if (!w) continue;
    if (stems.has(stem(w)) || (prefix && w.startsWith(prefix))) out.push([m.index, m.index + m[0].length]);
  }
  return out;
}
// A window of the line around its first match, with highlight ranges relative to it.
function makeSnippet(text, q) {
  let t = String(text || '').replace(/\s+/g, ' ').trim();
  let marks = highlights(t, q);
  if (t.length > SNIPPET) {
    const first = marks[0]?.[0] ?? 0;
    let s = Math.max(0, first - 60); if (s > 0) { const sp = t.lastIndexOf(' ', s); s = sp > 0 ? sp + 1 : s; }
    let e = Math.min(t.length, s + SNIPPET); if (e < t.length) { const sp = t.lastIndexOf(' ', e); e = sp > s + 40 ? sp : e; }
    const pre = s > 0 ? '… ' : '', post = e < t.length ? ' …' : '';
    marks = marks.filter(([a, b]) => a >= s && b <= e).map(([a, b]) => [a - s + pre.length, b - s + pre.length]);
    t = pre + t.slice(s, e) + post;
  }
  return { text: t, highlights: marks };
}

module.exports = { SearchIndex, normalize, words, stem, terms, makeSnippet, dayKey, SOURCES };
