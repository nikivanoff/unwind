'use strict';
// Manual measurement (NOT a unit test): node tests/perf_semantic.cjs [--server endpoint]
// Offline: index size and query time at the size of a real library (~10k conversations,
// ~50k chunks, 768 dims) with random vectors. With --server: embedding throughput of the
// local server on synthetic text (nothing of the real library is read).
const crypto = require('node:crypto'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const sem = require('../electron/semantic.cjs');
const { SearchIndex } = require('../electron/search.cjs');

async function offline() {
  const DOCS = 10000, PER = 5, DIM = 768, key = crypto.randomBytes(32);
  const entries = new Map();
  for (let d = 0; d < DOCS; d++) {
    const vecs = new Int8Array(PER * DIM), scales = new Float32Array(PER);
    for (let c = 0; c < PER; c++) { const v = Array.from({ length: DIM }, () => Math.random() - 0.5); const { q, scale } = sem.quantize(v); vecs.set(q, c * DIM); scales[c] = scale; }
    entries.set(`c:d${d}`, { sig: 'x', start: d, end: d, kind: 'conversation', lines: Int32Array.from({ length: PER }, (_, i) => i * 10), ends: Int32Array.from({ length: PER }, (_, i) => i * 10 + 12), scales, vecs });
  }
  let t = Date.now();
  const data = sem.encodeStore({ model: 'm', dim: DIM, entries }, key);
  const encodeMs = Date.now() - t; t = Date.now();
  sem.decodeStore(data, key);
  const decodeMs = Date.now() - t;
  const index = { ready: async () => {}, docs: [], byKey: new Map() };
  const s = new sem.SemanticIndex({ searchIndex: () => index, config: () => ({ endpoint: 'http://127.0.0.1:1/v1', model: 'm' }), embed: async (e, m, inputs) => inputs.map(() => Array.from({ length: DIM }, () => Math.random() - 0.5)) });
  s.loaded = true; s.model = 'm'; s.dim = DIM; s.entries = entries; s.state = 'ready';
  const times = [];
  for (let i = 0; i < 15; i++) { await s.search(`query ${i}`); times.push(s.lastQueryMs); }
  times.sort((a, b) => a - b);
  console.log(`offline: ${DOCS} conversations x ${PER} chunks x ${DIM} dims int8 -> ${(data.length / 1048576).toFixed(1)} MB encrypted (float32 would be ${(DOCS * PER * DIM * 4 / 1048576).toFixed(0)} MB); encode+encrypt ${encodeMs} ms, decrypt+decode ${decodeMs} ms; query scan median ${times[7].toFixed(1)} ms, max ${times.at(-1).toFixed(1)} ms`);
}
async function server(endpoint) {
  const vocab = 'the and we talked about work family church dinner money car school doctor trip weekend plans garden project meeting phone call kids music game coffee'.split(' ');
  const convs = Array.from({ length: 120 }, (_, i) => ({ id: `p${i}`, start: Date.now() - i * 3600000, end: Date.now() - i * 3600000 + 600000, title: `Synthetic ${i}`, spans: [],
    lines: Array.from({ length: 40 }, (_, j) => ({ at: Date.now() - i * 3600000 + j * 15000, text: Array.from({ length: 18 }, () => vocab[Math.floor(Math.random() * vocab.length)]).join(' ') })) }));
  const index = new SearchIndex({ conversations: () => convs, sessions: () => [], history: () => null });
  await index.ready();
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pendant-sem-perf-')), 'semantic.enc');
  const s = new sem.SemanticIndex({ searchIndex: () => index, config: () => ({ endpoint, model: '' }), file, key: crypto.randomBytes(32) });
  const t = Date.now();
  await s.update();
  const st = s.status(), ms = Date.now() - t;
  console.log(`server: ${st.documents} conversations (${(40 * 18 * 120).toLocaleString()} words) -> ${st.chunks} chunks with ${st.model} in ${(ms / 1000).toFixed(1)} s = ${(st.chunks / (ms / 1000)).toFixed(0)} chunks/s; ${st.bytes} bytes; ~${Math.round(st.bytes / st.chunks)} bytes/chunk`);
  const q = []; for (const text of ['money for the trip', 'doctor appointment', 'church on the weekend']) { const t0 = Date.now(); await s.search(text); q.push(Date.now() - t0); }
  console.log(`server: query (embed + scan) ${q.join(', ')} ms`);
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
}
(async () => {
  await offline();
  const i = process.argv.indexOf('--server');
  if (i > 0) await server(process.argv[i + 1] || 'http://127.0.0.1:1234/v1');
})().catch(e => { console.error(e); process.exitCode = 1; });
