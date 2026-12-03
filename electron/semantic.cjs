'use strict';
// Meaning search: an embedding index next to the keyword index, so "scripture"
// also finds a Psalm 23 conversation that never says the word.
//
// Conversations (recordings and imported Limitless history) are cut into windows
// of consecutive lines (~250 words, one or two lines of overlap, each prefixed with
// the conversation's title and date) and embedded by the local AI server's
// OpenAI-compatible /v1/embeddings (LM Studio, Ollama, llama-server). Vectors are
// L2-normalised and stored as int8 with one float scale per vector (1/4 of float32,
// cosine error ~0.5%), in ONE file encrypted with the vault key (AES-256-GCM, its own
// AAD). The file records the model and dimension: another model means a rebuild.
// Only documents whose text changed are embedded again; the work runs in the
// background in small batches, newest conversations first, and is saved as it goes
// so it resumes after a restart. Queries are brute-force dot products (~50k chunks
// x 768 dims in a few tens of ms), best chunk per conversation.
const crypto = require('node:crypto');
const fs = require('node:fs');
const { encrypt, decrypt, atomicWrite } = require('./core.cjs');
const { localEndpoint } = require('./ai.cjs');

const SEMANTIC_AAD = Buffer.from('pendant-local:semantic:v1');
const FORMAT = 1;
const CHUNK_WORDS = 250, MIN_CHUNK_WORDS = 60, OVERLAP_WORDS = 40, MAX_CHUNK_CHARS = 2400;
const BATCH = 32, PAUSE_MS = 15, SAVE_EVERY_MS = 30000, EMBED_TIMEOUT_MS = 120000, QUERY_TIMEOUT_MS = 6000;
const KINDS = new Set(['conversation', 'limitless']);
const EMBED_MODEL = /embed|nomic|bge|e5-|gte|minilm|arctic|mxbai/i;
// Task prefixes some embedding models are trained with (nomic, e5, mxbai, arctic).
function prefixes(model) {
  const m = String(model || '').toLowerCase();
  if (/nomic|pendant-embed/.test(m)) return { doc: 'search_document: ', query: 'search_query: ' };
  if (/\be5\b|e5-/.test(m)) return { doc: 'passage: ', query: 'query: ' };
  if (/mxbai|arctic/.test(m)) return { doc: '', query: 'Represent this sentence for searching relevant passages: ' };
  return { doc: '', query: '' };
}
const KEY_PREFIX = { conversation: 'c:', limitless: 'l:', reminder: 'r:', chat: 'a:' };
const keyOf = (kind, id) => (KEY_PREFIX[kind] || 'c:') + id;
const dateLabel = ms => (Number.isFinite(ms) ? new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '');
const countWords = text => (String(text).match(/\S+/g) || []).length;

// ---------- Chunking ----------
// doc: { title, start, summary?, texts:[line text] }. Returns [{line, end, text}]:
// line..end are the line numbers the window covers (inclusive).
function chunkDoc(doc) {
  const texts = doc.texts || [];
  const head = `${doc.title || 'Untitled conversation'}${doc.start ? ` (${dateLabel(doc.start)})` : ''}`;
  const out = [];
  let i = 0;
  while (i < texts.length) {
    let j = i, n = 0;
    const parts = [];
    while (j < texts.length && (n < CHUNK_WORDS || j === i)) {
      const t = String(texts[j] || '').replace(/\s+/g, ' ').trim();
      if (t) { parts.push(t); n += countWords(t); }
      j++;
    }
    // A short tail joins the window before it instead of standing alone.
    if (j < texts.length) {
      let rest = 0; for (let k = j; k < texts.length && rest < MIN_CHUNK_WORDS; k++) rest += countWords(texts[k] || '');
      if (rest < MIN_CHUNK_WORDS) { for (; j < texts.length; j++) { const t = String(texts[j] || '').replace(/\s+/g, ' ').trim(); if (t) parts.push(t); } }
    }
    if (parts.length) out.push({ line: i, end: j - 1, text: `${head}: ${parts.join(' ')}`.slice(0, MAX_CHUNK_CHARS) });
    if (j >= texts.length) break;
    // Next window starts a line or two back, about OVERLAP_WORDS words.
    let back = j, over = 0;
    while (back - 1 > i && over < OVERLAP_WORDS) { back--; over += countWords(texts[back] || ''); }
    i = back > i ? back : j;
  }
  if (doc.summary) out.push({ line: -2, end: -2, text: `${head}: ${String(doc.summary).slice(0, MAX_CHUNK_CHARS)}` });
  if (!out.length && doc.title) out.push({ line: -1, end: -1, text: head });
  return out;
}
function docSig(doc) {
  const h = crypto.createHash('sha1');
  h.update(String(doc.title || '')); h.update('\0'); h.update(String(doc.start || '')); h.update('\0'); h.update(String(doc.summary || ''));
  for (const t of doc.texts || []) { h.update('\0'); h.update(String(t)); }
  return h.digest('base64').slice(0, 16);
}

// ---------- Vectors ----------
function quantize(vector) {
  const dim = vector.length; let norm = 0;
  for (let k = 0; k < dim; k++) norm += vector[k] * vector[k];
  norm = Math.sqrt(norm) || 1;
  let max = 0; for (let k = 0; k < dim; k++) max = Math.max(max, Math.abs(vector[k] / norm));
  const scale = max / 127 || 1, q = new Int8Array(dim);
  for (let k = 0; k < dim; k++) q[k] = Math.round(vector[k] / norm / scale);
  return { q, scale };
}
function normalized(vector) {
  let norm = 0; for (const v of vector) norm += v * v; norm = Math.sqrt(norm) || 1;
  return Float32Array.from(vector, v => v / norm);
}

// ---------- Store file ----------
// [u32 header length][header JSON][f32 scales x chunks][i8 vectors x chunks x dim], then encrypted.
function encodeStore({ model, dim, entries }, key) {
  const docs = [], scales = [], vecs = [];
  let chunks = 0;
  for (const [k, e] of entries) {
    docs.push([k, e.sig, e.start, e.end, e.kind, Array.from(e.lines), Array.from(e.ends)]);
    scales.push(Buffer.from(e.scales.buffer, e.scales.byteOffset, e.scales.byteLength));
    vecs.push(Buffer.from(e.vecs.buffer, e.vecs.byteOffset, e.vecs.byteLength));
    chunks += e.scales.length;
  }
  const header = Buffer.from(JSON.stringify({ format: FORMAT, model, dim, chunks, docs }));
  const len = Buffer.alloc(4); len.writeUInt32LE(header.length);
  return encrypt(Buffer.concat([len, header, ...scales, ...vecs]), key, SEMANTIC_AAD);
}
function decodeStore(data, key) {
  const plain = decrypt(data, key, SEMANTIC_AAD);
  const hl = plain.readUInt32LE(0), header = JSON.parse(plain.subarray(4, 4 + hl).toString('utf8'));
  if (header.format !== FORMAT) throw new Error('Unknown meaning-search format.');
  const dim = header.dim, entries = new Map();
  let sOff = 4 + hl, vOff = sOff + header.chunks * 4;
  const copy = (start, bytes) => { const b = Buffer.alloc(bytes); plain.copy(b, 0, start, start + bytes); return b; };
  for (const [k, sig, start, end, kind, lines, ends] of header.docs) {
    const n = lines.length;
    const sb = copy(sOff, n * 4), vb = copy(vOff, n * dim);
    entries.set(k, { sig, start, end, kind, lines: Int32Array.from(lines), ends: Int32Array.from(ends), scales: new Float32Array(sb.buffer, sb.byteOffset, n), vecs: new Int8Array(vb.buffer, vb.byteOffset, n * dim) });
    sOff += n * 4; vOff += n * dim;
  }
  return { model: header.model, dim, entries };
}

// ---------- Server ----------
async function embed(endpoint, model, inputs, { timeout = EMBED_TIMEOUT_MS, signal } = {}) {
  const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), timeout);
  const abort = () => controller.abort(); signal?.addEventListener?.('abort', abort);
  try {
    const r = await fetch(`${localEndpoint(endpoint)}/embeddings`, { method: 'POST', signal: controller.signal, redirect: 'error', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model, input: inputs }) });
    if (!r.ok) { let reason = ''; try { reason = String((await r.json())?.error?.message || ''); } catch { /* none */ } throw new Error(`Embedding failed (${r.status})${reason ? `: ${reason.slice(0, 200)}` : ''}`); }
    const data = await r.json();
    const rows = (Array.isArray(data?.data) ? data.data : []).slice().sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map(d => d?.embedding);
    if (rows.length !== inputs.length || rows.some(v => !Array.isArray(v) || !v.length)) throw new Error('The embedding server returned an unexpected answer.');
    return rows;
  } catch (error) {
    if (error.name === 'AbortError') throw new Error(signal?.aborted ? 'Stopped.' : 'The embedding server did not answer in time.');
    throw error;
  } finally { clearTimeout(timer); signal?.removeEventListener?.('abort', abort); }
}
async function listEmbedModels(endpoint) {
  const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const r = await fetch(`${localEndpoint(endpoint)}/models`, { signal: controller.signal, redirect: 'error' });
    if (!r.ok) return [];
    const data = await r.json();
    return (Array.isArray(data?.data) ? data.data : []).map(m => m?.id).filter(id => typeof id === 'string' && EMBED_MODEL.test(id)).slice(0, 50);
  } catch { return []; } finally { clearTimeout(timer); }
}

// ---------- Index ----------
class SemanticIndex {
  // searchIndex(): SearchIndex; config(): {endpoint, model} (model '' = pick one); file/key: the encrypted store.
  constructor({ searchIndex, config, file = null, key = null, embed: embedFn = embed, listModels = listEmbedModels, onChange = () => {}, now = () => Date.now(), batch = BATCH, pauseMs = PAUSE_MS }) {
    Object.assign(this, { searchIndex, config, file, key, embedFn, listModels, onChange, now, batch, pauseMs });
    this.model = ''; this.dim = 0; this.entries = new Map(); this.loaded = false;
    this.state = 'idle'; this.error = ''; this.progress = null; this.running = null; this.again = false; this.dirty = false; this.lastSave = 0;
    this.queryCache = new Map(); this.controller = null; this.bytes = 0; this.lastQueryMs = null;
  }
  load() {
    if (this.loaded) return; this.loaded = true;
    if (!this.file || !this.key || !fs.existsSync(this.file)) return;
    try { const s = decodeStore(fs.readFileSync(this.file), this.key); this.model = s.model; this.dim = s.dim; this.entries = s.entries; this.bytes = fs.statSync(this.file).size; }
    catch (error) { this.entries = new Map(); this.error = `The meaning-search index could not be read and will be rebuilt (${error.message}).`; }
  }
  save(force = false) {
    if (!this.file || !this.key || (!this.dirty && !force)) return;
    const data = encodeStore({ model: this.model, dim: this.dim, entries: this.entries }, this.key);
    atomicWrite(this.file, data); this.bytes = data.length; this.dirty = false; this.lastSave = this.now();
  }
  chunks() { let n = 0; for (const e of this.entries.values()) n += e.scales.length; return n; }
  status() {
    return { state: this.state, model: this.model || null, documents: this.entries.size, chunks: this.chunks(), dim: this.dim, bytes: this.bytes, error: this.error,
      progress: this.progress ? { ...this.progress } : null, queryMs: this.lastQueryMs };
  }
  // True when queries can use meaning search (built, or partly built with the right model).
  usable() { this.load(); return !!this.model && this.entries.size > 0 && this.state !== 'unavailable'; }
  async resolveModel() {
    const { endpoint, model } = this.config();
    if (!endpoint) return '';
    if (model) return model;
    const found = await this.listModels(endpoint);
    return found.find(m => /pendant-embed|nomic/i.test(m)) || found[0] || '';
  }
  // Starts (or schedules) a background pass; resolves when it ends.
  update() {
    if (this.running) { this.again = true; return this.running; }
    this.running = this.pass().catch(error => { this.state = 'error'; this.error = String(error?.message || error).slice(0, 300); })
      .finally(() => { this.running = null; this.progress = null; this.onChange(); if (this.again) { this.again = false; setTimeout(() => void this.update(), 2000).unref?.(); } });
    return this.running;
  }
  stop() { this.controller?.abort(); }
  async pass() {
    this.load();
    const index = this.searchIndex();
    await index.ready();
    const model = await this.resolveModel();
    if (!model) { this.state = 'unavailable'; this.error = ''; this.onChange(); return; }
    const { endpoint } = this.config();
    if (this.model && this.model !== model) { this.entries = new Map(); this.dim = 0; this.dirty = true; this.queryCache.clear(); }
    this.model = model; this.error = '';
    // Which documents need (re-)embedding; deleted ones are dropped.
    const want = new Map();
    for (const doc of index.docs) if (doc && KINDS.has(doc.kind)) want.set(doc.key, doc);
    for (const k of [...this.entries.keys()]) if (!want.has(k)) { this.entries.delete(k); this.dirty = true; }
    const todo = [];
    for (const [k, doc] of want) {
      const sig = docSig(doc), have = this.entries.get(k);
      if (have && have.sig === sig) { if (have.start !== doc.start || have.end !== doc.end) { have.start = doc.start; have.end = doc.end; this.dirty = true; } continue; }
      todo.push({ k, doc, sig });
    }
    todo.sort((a, b) => b.doc.start - a.doc.start); // newest first: recent questions work soonest
    if (!todo.length) { this.state = 'ready'; this.save(); this.onChange(); return; }
    const { doc: prefix } = prefixes(model);
    this.state = 'building'; this.progress = { done: 0, total: todo.length, startedAt: this.now() }; this.onChange();
    this.controller = new AbortController();
    // Fill batches with whole documents' chunks so each document is stored complete.
    let queue = [];
    const flush = async () => {
      if (!queue.length) return;
      const inputs = queue.flatMap(item => item.chunks.map(c => prefix + c.text));
      const rows = [];
      for (let s = 0; s < inputs.length; s += this.batch) rows.push(...await this.embedFn(endpoint, model, inputs.slice(s, s + this.batch), { signal: this.controller.signal }));
      let r = 0;
      for (const item of queue) {
        const n = item.chunks.length, dim = rows[0].length;
        if (!this.dim) this.dim = dim;
        if (dim !== this.dim) throw new Error('The embedding model changed while indexing.');
        const vecs = new Int8Array(n * dim), scales = new Float32Array(n);
        item.chunks.forEach((c, i) => { const { q, scale } = quantize(rows[r++]); vecs.set(q, i * dim); scales[i] = scale; });
        this.entries.set(item.k, { sig: item.sig, start: item.doc.start, end: item.doc.end, kind: item.doc.kind, lines: Int32Array.from(item.chunks, c => c.line), ends: Int32Array.from(item.chunks, c => c.end), scales, vecs });
        this.progress.done++;
      }
      queue = []; this.dirty = true; this.onChange();
      if (this.now() - this.lastSave > SAVE_EVERY_MS) this.save();
      await new Promise(res => setTimeout(res, this.pauseMs));
    };
    let pending = 0;
    for (const item of todo) {
      if (this.controller.signal.aborted) break;
      // The document may have been edited or removed since the list was made.
      const doc = index.docs[index.byKey.get(item.k)] || item.doc;
      const chunks = chunkDoc({ title: doc.title, start: doc.start, summary: doc.summary, texts: doc.texts });
      if (!chunks.length) { this.progress.done++; continue; }
      queue.push({ ...item, doc, sig: docSig(doc), chunks }); pending += chunks.length;
      if (pending >= this.batch) { pending = 0; await flush(); }
    }
    await flush();
    this.save();
    this.state = 'ready'; this.onChange();
  }
  async queryVector(text) {
    const { endpoint } = this.config();
    const cached = this.queryCache.get(text);
    if (cached) return cached;
    const [row] = await this.embedFn(endpoint, this.model, [prefixes(this.model).query + text], { timeout: QUERY_TIMEOUT_MS });
    if (row.length !== this.dim) throw new Error('Embedding size mismatch.');
    const v = normalized(row);
    this.queryCache.set(text, v); if (this.queryCache.size > 200) this.queryCache.delete(this.queryCache.keys().next().value);
    return v;
  }
  // Best chunk per document: [{key, kind, score, line, end}] (score = cosine), best first.
  async search(text, { limit = 50, from = null, to = null } = {}) {
    if (!this.usable()) return [];
    const q = await this.queryVector(String(text || '').slice(0, 1000));
    const started = process.hrtime.bigint();
    const dim = this.dim, out = [];
    for (const [key, e] of this.entries) {
      if (from !== null && e.end < from) continue;
      if (to !== null && e.start > to) continue;
      const v = e.vecs, n = e.scales.length;
      let best = -2, bi = 0;
      for (let c = 0; c < n; c++) {
        let dot = 0; const o = c * dim;
        for (let k = 0; k < dim; k++) dot += q[k] * v[o + k];
        dot *= e.scales[c];
        if (dot > best) { best = dot; bi = c; }
      }
      out.push({ key, kind: e.kind, id: key.slice(2), score: best, line: e.lines[bi], end: e.ends[bi], start: e.start });
    }
    out.sort((a, b) => b.score - a.score);
    this.lastQueryMs = Number(process.hrtime.bigint() - started) / 1e6;
    return out.slice(0, limit);
  }
}

// ---------- Fusion ----------
// Reciprocal rank fusion: score(d) = sum over lists of 1/(k + rank).
function rrf(lists, k = 60) {
  const out = new Map();
  for (const { items, weight = 1 } of lists) items.forEach((key, rank) => out.set(key, (out.get(key) || 0) + weight / (k + rank + 1)));
  return out;
}
// Meaning hits worth showing: close to the best one and above a floor.
const SEMANTIC_FLOOR = 0.5, SEMANTIC_MARGIN = 0.12;
function relevantSemantic(hits, { floor = SEMANTIC_FLOOR, margin = SEMANTIC_MARGIN } = {}) {
  if (!hits.length) return [];
  const best = hits[0].score;
  return hits.filter(h => h.score >= Math.max(floor, best - margin));
}
// Search page: keyword results and meaning hits in one ranked list. Meaning-only
// results are flagged `related` (they hold none of the typed words).
async function hybridSearch(index, semantic, query, { filters = {}, limit = 50, offset = 0, timeout = 1500 } = {}) {
  const keyword = index.search(query, { filters, limit: Math.min(400, offset + limit + 50), offset: 0 });
  const plain = String(query || '').trim();
  if (!semantic?.usable?.() || plain.length < 3 || /"/.test(plain) || filters?.speaker) return { ...keyword, results: keyword.results.slice(offset, offset + limit), semantic: false };
  let hits = [];
  try {
    const f = index.filters(filters);
    hits = await Promise.race([semantic.search(plain, { limit: 60, from: f.from, to: f.to }), new Promise((_, no) => setTimeout(() => no(new Error('timeout')), timeout).unref?.())]);
  } catch { return { ...keyword, results: keyword.results.slice(offset, offset + limit), semantic: false }; }
  const f = index.filters(filters);
  hits = relevantSemantic(hits).filter(h => { const idx = index.byKey.get(h.key); const doc = idx === undefined ? null : index.docs[idx]; return doc && index.passes(doc, f); });
  const byKey = new Map(keyword.results.map(r => [keyOf(r.kind, r.id), r]));
  const fused = rrf([{ items: keyword.results.map(r => keyOf(r.kind, r.id)) }, { items: hits.map(h => h.key) }]);
  const hitBy = new Map(hits.map(h => [h.key, h]));
  const ranked = [...fused.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k);
  const results = [];
  for (const k of ranked) {
    if (byKey.has(k)) results.push(byKey.get(k));
    else { const r = index.resultAt(k, hitBy.get(k).line, plain); if (r) results.push({ ...r, related: true }); }
  }
  const added = results.length - keyword.results.length;
  return { ...keyword, results: results.slice(offset, offset + limit), total: keyword.total + Math.max(0, added), semantic: true, ms: keyword.ms + (semantic.lastQueryMs || 0) };
}

module.exports = { SemanticIndex, chunkDoc, docSig, quantize, encodeStore, decodeStore, embed, listEmbedModels, prefixes, rrf, relevantSemantic, hybridSearch, keyOf, SEMANTIC_AAD, EMBED_MODEL };
