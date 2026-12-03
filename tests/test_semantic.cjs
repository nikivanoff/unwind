'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto'), http = require('node:http');
const { SearchIndex } = require('../electron/search.cjs');
const sem = require('../electron/semantic.cjs');
const ask = require('../electron/ask.cjs');

const T = s => new Date(s).getTime();
const NOW = new Date('2026-11-28T15:00:00');
function conversation(id, start, title, lines) {
  return { id, start: T(start), end: T(start) + lines.length * 60000, title, spans: [{ sessionId: 's1', offset: 0, duration: 600, start: T(start) }],
    lines: lines.map((text, i) => ({ at: T(start) + i * 60000, text, sessionId: 's1', offset: i * 60 })) };
}
// The failing case from real use: only the OLD conversation says "scripture".
const library = () => [
  conversation('c_study', '2026-10-06T19:00:00', 'Bible study', ['Tonight we read scripture from Romans.', 'Nothing can separate us from the love of God.']),
  conversation('c_psalm1', '2026-11-26T08:00:00', 'Morning devotional', ['I read Psalm twenty three this morning.', 'The Lord is my shepherd, I shall not want.']),
  conversation('c_psalm2', '2026-11-27T20:00:00', 'Psalm 23 with Grandma', ['We went through Psalm twenty three verse by verse.', 'Thy rod and thy staff, they comfort me.']),
  conversation('c_milk', '2026-11-25T10:00:00', 'Groceries', ['We need milk, eggs and bread.', 'Grab bananas too.']),
  conversation('c_car', '2026-11-20T10:00:00', 'Car', ['The check engine light is on again.', 'Book the mechanic for Tuesday.']),
];
// A toy embedding: words of one topic share a dimension, so meaning beats spelling.
const TOPICS = [/scripture|psalm|lord|shepherd|verse|bible|god|romans|rod|staff|devotional/, /milk|eggs|bread|bananas|grocer/, /engine|mechanic|car/];
function fakeVector(text) {
  const v = new Array(16).fill(0.01);
  for (const w of String(text).toLowerCase().replace(/^search_(document|query): /, '').match(/[a-z]+/g) || []) {
    const t = TOPICS.findIndex(re => re.test(w));
    if (t >= 0) v[t] += 1; else v[3 + (w.charCodeAt(0) % 13)] += 0.05;
  }
  return v;
}
function fakeEmbed(log = []) { return async (endpoint, model, inputs) => { log.push({ model, inputs }); return inputs.map(fakeVector); }; }
async function setup({ convs = library(), model = '', file = null, key = crypto.randomBytes(32), log = [], models = ['text-embedding-nomic-embed-text-v1.5'] } = {}) {
  const state = { convs };
  const index = new SearchIndex({ conversations: () => state.convs, sessions: () => [{ id: 's1', source: 'pendant' }], history: () => null });
  await index.ready();
  const config = { endpoint: 'http://127.0.0.1:1/v1', model };
  const semantic = new sem.SemanticIndex({ searchIndex: () => index, config: () => config, file, key, embed: fakeEmbed(log), listModels: async () => models, pauseMs: 0 });
  return { index, semantic, state, config, log, key };
}
const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pendant-sem-')), 'semantic.enc');

test('chunking: ~250-word windows with overlap and title context; short tails join; summary chunk', () => {
  const line = n => Array.from({ length: n }, (_, i) => `w${i}`).join(' ');
  const texts = Array.from({ length: 30 }, () => line(30)); // 900 words
  const chunks = sem.chunkDoc({ title: 'Long talk', start: T('2026-11-27T10:00:00'), summary: 'A summary.', texts });
  const windows = chunks.filter(c => c.line >= 0);
  assert.ok(windows.length >= 3 && windows.length <= 5, `got ${windows.length}`);
  assert.ok(windows.every(c => c.text.startsWith('Long talk (Nov 27, 2026): ')));
  for (let i = 1; i < windows.length; i++) assert.ok(windows[i].line <= windows[i - 1].end, 'windows overlap by a line or more');
  assert.equal(windows.at(-1).end, 29, 'the last line is covered');
  assert.ok(windows.every(c => (c.text.match(/\S+/g) || []).length < 400));
  assert.deepEqual(chunks.at(-1), { line: -2, end: -2, text: 'Long talk (Nov 27, 2026): A summary.' });
  const short = sem.chunkDoc({ title: 'Hi', start: 0, texts: ['hello there', 'bye'] });
  assert.equal(short.length, 1); assert.equal(short[0].end, 1);
  const tail = sem.chunkDoc({ title: 't', texts: [line(250), line(10)] });
  assert.equal(tail.length, 1, 'a 10-word tail joins the window before it');
  assert.deepEqual(sem.chunkDoc({ title: 'Only a title', texts: [] }).map(c => c.line), [-1]);
});

test('int8 quantization keeps cosine within 1%', () => {
  const a = Array.from({ length: 768 }, () => Math.random() - 0.5), b = a.map(x => x + (Math.random() - 0.5) * 0.8);
  const cos = (x, y) => { let d = 0, nx = 0, ny = 0; for (let i = 0; i < x.length; i++) { d += x[i] * y[i]; nx += x[i] ** 2; ny += y[i] ** 2; } return d / Math.sqrt(nx * ny); };
  const qa = sem.quantize(a), nb = Float32Array.from(b, v => v / Math.hypot(...b));
  let dot = 0; for (let i = 0; i < 768; i++) dot += qa.q[i] * nb[i];
  assert.ok(Math.abs(dot * qa.scale - cos(a, b)) < 0.01);
});

test('store is encrypted with the vault key, records model and dimension, and refuses another key', () => {
  const key = crypto.randomBytes(32);
  const entries = new Map([['c:x', { sig: 's', start: 1, end: 2, kind: 'conversation', lines: Int32Array.from([0, 3]), ends: Int32Array.from([3, 5]), scales: Float32Array.from([0.01, 0.02]), vecs: Int8Array.from([1, -2, 3, 4, -5, 6]) }]]);
  const data = sem.encodeStore({ model: 'nomic-secret-model', dim: 3, entries }, key);
  assert.equal(data.subarray(0, 5).toString(), 'PLOC1');
  assert.ok(!data.includes(Buffer.from('nomic-secret-model')) && !data.includes(Buffer.from('c:x')), 'nothing readable on disk');
  const back = sem.decodeStore(data, key);
  assert.equal(back.model, 'nomic-secret-model'); assert.equal(back.dim, 3);
  const e = back.entries.get('c:x');
  assert.deepEqual([...e.vecs], [1, -2, 3, 4, -5, 6]); assert.deepEqual([...e.lines], [0, 3]); assert.deepEqual([...e.ends], [3, 5]);
  assert.ok(Math.abs(e.scales[1] - 0.02) < 1e-7);
  assert.throws(() => sem.decodeStore(data, crypto.randomBytes(32)), /could not be authenticated/);
  const vault = require('../electron/core.cjs').encrypt(Buffer.from('x'), key); // another AAD (audio) is not a semantic store
  assert.throws(() => sem.decodeStore(vault, key));
});

test('background build: auto-picks the embedding model, uses task prefixes, resumes, re-embeds only changes, rebuilds on a model change', async () => {
  const file = tmpFile();
  const s = await setup({ file });
  await s.semantic.update();
  let st = s.semantic.status();
  assert.equal(st.state, 'ready'); assert.equal(st.model, 'text-embedding-nomic-embed-text-v1.5'); assert.equal(st.documents, 5); assert.equal(st.dim, 16);
  assert.ok(s.log.every(c => c.inputs.every(t => t.startsWith('search_document: '))));
  assert.equal(s.log[0].inputs[0].includes('Psalm 23 with Grandma'), true, 'newest conversations are embedded first');
  assert.ok(fs.statSync(file).size > 0);
  // A new app session reads the file and embeds nothing.
  const log2 = [];
  const again = new sem.SemanticIndex({ searchIndex: () => s.index, config: () => s.config, file, key: s.key, embed: fakeEmbed(log2), listModels: async () => ['text-embedding-nomic-embed-text-v1.5'], pauseMs: 0 });
  await again.update();
  assert.equal(log2.length, 0); assert.equal(again.status().documents, 5);
  // An edited and a new conversation: only those two are embedded; a deleted one is dropped.
  s.state.convs = s.state.convs.filter(c => c.id !== 'c_car').map(c => (c.id === 'c_milk' ? { ...c, title: 'Groceries list' } : c)).concat(conversation('c_new', '2026-11-28T09:00:00', 'New', ['Brand new talk about bread.']));
  await again.update();
  assert.deepEqual(log2.flatMap(c => c.inputs).map(t => t.split(':')[1].trim().split(' (')[0]).sort(), ['Groceries list', 'New']);
  assert.equal(again.status().documents, 5);
  assert.ok(!again.entries.has('c:c_car'));
  // Another embedding model: everything is embedded again.
  s.config.model = 'bge-small';
  const before = log2.length;
  await again.update();
  assert.equal(log2.slice(before).flatMap(c => c.inputs).length, 5);
  assert.ok(log2.slice(before).every(c => c.model === 'bge-small' && !c.inputs[0].startsWith('search_document')), 'no nomic prefix for other models');
  // No embedding model offered: keyword only.
  const none = await setup({ models: [] });
  await none.semantic.update();
  assert.equal(none.semantic.status().state, 'unavailable'); assert.equal(none.semantic.usable(), false);
  assert.deepEqual(await none.semantic.search('anything'), []);
});

test('an interrupted build keeps what was done and resumes there', async () => {
  const file = tmpFile(), key = crypto.randomBytes(32);
  const s = await setup({ file, key });
  let calls = 0;
  s.semantic.batch = 2;
  s.semantic.embedFn = async (e, m, inputs) => { if (++calls > 1) throw new Error('server went away'); return inputs.map(fakeVector); };
  await s.semantic.update();
  assert.equal(s.semantic.status().state, 'error');
  assert.match(s.semantic.status().error, /server went away/);
  const done = s.semantic.status().documents;
  assert.ok(done > 0 && done < 5, `partial: ${done}`);
  s.semantic.save(true);
  const log = [];
  const resumed = new sem.SemanticIndex({ searchIndex: () => s.index, config: () => s.config, file, key, embed: fakeEmbed(log), listModels: async () => ['nomic-embed'], pauseMs: 0 });
  s.config.model = 'text-embedding-nomic-embed-text-v1.5';
  await resumed.update();
  assert.equal(resumed.status().documents, 5);
  assert.equal(log.flatMap(c => c.inputs).length, 5 - done, 'only the rest is embedded');
});

test('meaning search finds Psalm 23 for "scripture"; RRF fusion and the Search page mark related results', async () => {
  const s = await setup();
  await s.semantic.update();
  const hits = await s.semantic.search('scripture');
  assert.deepEqual(hits.slice(0, 3).map(h => h.id).sort(), ['c_psalm1', 'c_psalm2', 'c_study']);
  assert.ok(hits[0].score > hits[3].score + 0.3);
  assert.equal(s.semantic.queryCache.size, 1, 'the query vector is cached');
  assert.deepEqual(sem.relevantSemantic([{ score: 0.8 }, { score: 0.7 }, { score: 0.6 }, { score: 0.4 }]).length, 2);
  const fused = sem.rrf([{ items: ['a', 'b', 'c'] }, { items: ['c', 'a'] }]);
  assert.deepEqual([...fused.entries()].sort((x, y) => y[1] - x[1]).map(([k]) => k), ['a', 'c', 'b']);
  assert.ok(Math.abs(fused.get('a') - (1 / 61 + 1 / 62)) < 1e-12);
  const page = await sem.hybridSearch(s.index, s.semantic, 'scripture', { limit: 10 });
  assert.equal(page.semantic, true);
  assert.equal(page.results[0].id, 'c_study', 'the exact word match ranks first');
  const related = page.results.filter(r => r.related).map(r => r.id).sort();
  assert.deepEqual(related, ['c_psalm1', 'c_psalm2']);
  assert.ok(!page.results.some(r => r.id === 'c_milk'), 'unrelated conversations stay out');
  assert.equal(page.total, 3);
  const psalm = page.results.find(r => r.id === 'c_psalm2');
  assert.equal(psalm.conversationId, 'c_psalm2'); assert.equal(typeof psalm.sessionId, 'string'); assert.equal(psalm.line, 0);
  // Exact phrases, speaker filters, short queries and a broken server stay keyword-only.
  assert.equal((await sem.hybridSearch(s.index, s.semantic, '"read scripture"')).semantic, false);
  assert.equal((await sem.hybridSearch(s.index, s.semantic, 'sc')).semantic, false);
  assert.equal((await sem.hybridSearch(s.index, null, 'scripture')).results.length, 1);
  s.semantic.embedFn = async () => { throw new Error('down'); };
  const down = await sem.hybridSearch(s.index, s.semantic, 'bible verse');
  assert.equal(down.semantic, false);
  // Date filters apply to meaning hits too.
  const s2 = await setup(); await s2.semantic.update();
  const recent = await sem.hybridSearch(s2.index, s2.semantic, 'scripture', { filters: { from: T('2026-11-27T00:00:00') } });
  assert.deepEqual(recent.results.map(r => r.id), ['c_psalm2']);
});

test('recency questions read the newest relevant conversations, newest first', async () => {
  const s = await setup();
  await s.semantic.update();
  const q = 'What was the last conversation regarding scripture about?';
  assert.deepEqual(ask.questionIntent(q), { recency: true, listing: false });
  assert.equal(ask.questionIntent('what did I do last week', ask.dateIntent('what did I do last week', NOW)).recency, false, '"last week" is a date, not recency');
  assert.equal(ask.questionIntent('how many times did I mention the car?').listing, true);
  assert.deepEqual(ask.queryWords(q), ['scripture']);
  // Keyword-only (the old behaviour): only the October study is found.
  const old = ask.retrieve(s.index, q, { now: NOW });
  assert.deepEqual([...new Set(old.excerpts.map(e => e.conversationId))], ['c_study']);
  const r = await ask.gather(s.index, q, { semantic: s.semantic, now: NOW });
  assert.equal(r.mode, 'hybrid'); assert.equal(r.recency, true);
  const order = [...new Set(r.excerpts.map(e => e.conversationId))];
  assert.deepEqual(order, ['c_psalm2', 'c_psalm1', 'c_study'], 'newest first');
  assert.equal(r.excerpts[0].n, 1);
  const prompt = ask.buildMessages(q, r, [], NOW).at(-1).content;
  assert.match(prompt, /NEWEST FIRST/);
  assert.ok(prompt.indexOf('Psalm 23 with Grandma') < prompt.indexOf('Bible study'));
  assert.ok(!/Groceries|Car/.test(prompt), 'irrelevant conversations are not read');
  // A non-recency question keeps date order.
  const plain = await ask.gather(s.index, 'what did we read in scripture?', { semantic: s.semantic, now: NOW });
  const plainOrder = [...new Set(plain.excerpts.map(e => e.conversationId))];
  assert.deepEqual(plainOrder, [...plainOrder].sort((a, b) => s.index.getConversation(a).start - s.index.getConversation(b).start));
  assert.doesNotMatch(ask.buildMessages('x', plain, [], NOW).at(-1).content, /NEWEST FIRST/);
});

test('listing questions read more conversations, with shorter windows', () => {
  const convs = Array.from({ length: 15 }, (_, i) => conversation(`c${i}`, `2026-11-${String(i + 1).padStart(2, '0')}T10:00:00`, `Talk ${i}`, Array.from({ length: 30 }, (_, j) => (j === 15 ? 'We talked about the car again.' : `filler line ${j}`))));
  const index = new SearchIndex({ conversations: () => convs, sessions: () => [{ id: 's1', source: 'pendant' }], history: () => null });
  const many = ask.retrieve(index, 'How many times did I talk about the car?', { now: NOW, budgetTokens: 20000 });
  assert.equal(many.listing, true);
  assert.equal(many.conversations, 15);
  const normal = ask.retrieve(index, 'What did I say about the car?', { now: NOW, budgetTokens: 20000 });
  assert.equal(normal.conversations, 8);
  assert.ok(many.excerpts.filter(e => e.conversationId === 'c0').length < normal.excerpts.filter(e => e.conversationId === normal.excerpts[0].conversationId).length);
});

test('query expansion: parses the model reply and widens keyword search when there is no meaning search', async () => {
  assert.deepEqual(ask.parseExpansion('<think>hm</think>["Bible", "psalm", "the Lord", "verse", "scripture", 7]', ['scripture']), ['bible', 'psalm', 'lord', 'verse']);
  assert.deepEqual(ask.parseExpansion('Related: bible, psalm\nprayer'), ['bible', 'psalm', 'prayer']);
  assert.deepEqual(ask.parseExpansion(''), []);
  assert.deepEqual(ask.parseExpansion('[psalm bible'), ['psalm', 'bible']);
  const s = await setup();
  const asked = [];
  const r = await ask.gather(s.index, 'What was the last conversation regarding scripture about?', { semantic: null, endpoint: 'http://127.0.0.1:1/v1', model: 'chat', now: NOW, expand: async (e, m, q) => { asked.push(q); return ['psalm', 'bible', 'lord']; } });
  assert.equal(asked.length, 1);
  assert.equal(r.mode, 'expanded');
  assert.equal([...new Set(r.excerpts.map(e => e.conversationId))][0], 'c_psalm2', 'the newest Psalm conversation comes first');
  // No model chosen or a broken meaning index: still answers from keywords.
  const k = await ask.gather(s.index, 'scripture', { semantic: { usable: () => true, search: async () => { throw new Error('down'); } }, now: NOW });
  assert.equal(k.mode, 'keyword'); assert.equal(k.excerpts[0].conversationId, 'c_study');
  // A real (local) server: JSON list in, words out, reasoning off, short budget; a broken server gives [].
  const bodies = [];
  const server = http.createServer((req, res) => { let b = ''; req.on('data', d => { b += d; }); req.on('end', () => { bodies.push(JSON.parse(b)); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: { content: '["Bible","psalm"]' } }] })); }); });
  await new Promise(r2 => server.listen(0, '127.0.0.1', r2));
  try {
    const words = await ask.expandQuery(`http://127.0.0.1:${server.address().port}/v1`, 'chat', 'scripture talk');
    assert.deepEqual(words, ['bible', 'psalm']);
    assert.equal(bodies[0].reasoning_effort, 'none'); assert.equal(bodies[0].max_tokens, 120); assert.equal(bodies[0].stream, false);
  } finally { server.close(); }
  assert.deepEqual(await ask.expandQuery('http://127.0.0.1:9/v1', 'chat', 'x', { timeout: 500 }), []);
});

test('think it through: reasoning allowed with a bigger budget, a thinking signal, and think blocks stripped', async () => {
  const bodies = [];
  const server = http.createServer((req, res) => {
    let b = ''; req.on('data', d => { b += d; });
    req.on('end', () => {
      bodies.push(JSON.parse(b));
      res.setHeader('content-type', 'text/event-stream');
      const send = delta => res.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
      send({ reasoning_content: 'let me think' }); send({ content: '<think>more</think>' }); send({ content: 'Psalm 23 [1].' });
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const endpoint = `http://127.0.0.1:${server.address().port}/v1`;
    let thinking = 0;
    assert.equal(await ask.complete(endpoint, 'm', [], { think: true, onReasoning: () => { thinking++; } }), 'Psalm 23 [1].');
    assert.equal(thinking, 1);
    assert.equal(bodies[0].reasoning_effort, 'low'); assert.equal(bodies[0].max_tokens, ask.THINK_ANSWER_TOKENS);
    await ask.complete(endpoint, 'm', []);
    assert.equal(bodies[1].reasoning_effort, 'none'); assert.equal(bodies[1].max_tokens, ask.MAX_ANSWER_TOKENS);
  } finally { server.close(); }
  const r = { excerpts: [], conversations: 0, context: '', intent: null };
  assert.match(ask.buildMessages('q', r, [], NOW)[0].content, /\/no_think/);
  assert.doesNotMatch(ask.buildMessages('q', r, [], NOW, { think: true })[0].content, /\/no_think/);
});

test('Assistant passes think through, emits a thinking phase, and uses meaning search', async () => {
  const { Assistant } = require('../electron/assistant.cjs');
  const s = await setup(); await s.semantic.update();
  const lib = { settings: { aiEndpoint: 'http://127.0.0.1:1/v1', aiModel: 'm' }, askChats: [] };
  const events = [], seen = [];
  const assistant = new Assistant({ library: () => lib, save: () => {}, searchIndex: () => s.index, semantic: () => s.semantic, history: () => null, reminders: async () => [], send: e => events.push(e), now: () => NOW,
    contextBudget: async () => 6000, expand: async () => { throw new Error('not used with meaning search'); },
    complete: async (endpoint, model, messages, opts) => { seen.push({ messages, opts }); opts.onReasoning(); return 'It was Psalm 23 with Grandma [1].'; } });
  const { promise } = assistant.sendQuestion({ chatId: null, question: 'What was the last conversation regarding scripture about?', think: true });
  await promise;
  assert.equal(seen[0].opts.think, true);
  assert.ok(events.some(e => e.phase === 'thinking'));
  const done = events.find(e => e.phase === 'done').message;
  assert.equal(done.citations[0].conversationId, 'c_psalm2');
  assert.equal(done.retrieved.mode, 'hybrid'); assert.equal(done.retrieved.newestFirst, true); assert.equal(done.thought, true);
  const second = assistant.sendQuestion({ chatId: null, question: 'scripture?' });
  await second.promise;
  assert.equal(seen[1].opts.think, false);
});

test('the built-in engine embedding model (nomic underneath) gets nomic task prefixes',()=>{
 const {prefixes}=require('../electron/semantic.cjs');
 assert.deepEqual(prefixes('pendant-embed'),{doc:'search_document: ',query:'search_query: '});
});
