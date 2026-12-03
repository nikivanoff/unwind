'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { SearchIndex, stem, makeSnippet } = require('../electron/search.cjs');

const T = (s) => Date.parse(s);
const plain = (v) => JSON.parse(JSON.stringify(v));
function conversation(id, start, lines, extra = {}) {
  return { id, start: T(start), end: T(start) + 600000, title: extra.title || 'Untitled', spans: [{ sessionId: extra.sessionId || 's1', offset: 0, duration: 600, start: T(start) }],
    lines: lines.map((l, i) => ({ at: T(start) + i * 1000, text: typeof l === 'string' ? l : l.text, sessionId: extra.sessionId || 's1', offset: i * 2, ...(typeof l === 'string' ? {} : { speaker: l.speaker }) })), ...extra };
}
function historyStore({ conversations = [], reminders = [], chats = [], importedAt = 'a' } = {}) {
  return { summary: () => ({ importedAt, conversations: conversations.length, reminders: reminders.length, chats: chats.length }),
    readAll: () => ({ all: new Map(conversations.map(c => [c.id, c])) }), reminders: () => reminders, chats: () => chats };
}
function make({ convs = [], sessions = [{ id: 's1', source: 'pendant' }], history = null } = {}) {
  const state = { convs, sessions, history };
  const index = new SearchIndex({ conversations: () => state.convs, sessions: () => state.sessions, history: () => state.history });
  return { index, state };
}

test('stemming joins word forms and leaves numbers and short words alone', () => {
  assert.equal(stem('challenges'), stem('challenge'));
  assert.equal(stem('biking'), stem('bike'));
  assert.equal(stem('running'), 'run');
  assert.equal(stem('stories'), 'story');
  assert.equal(stem('1667'), '1667');
  assert.equal(stem('was'), 'was');
});

test('finds recording conversations by line, title and summary, with jump-to-moment', async () => {
  const { index } = make({ convs: [
    conversation('c_1', '2026-11-27T20:00:00', ['Can you walk me through Psalm 23, verse by verse?', { text: 'The valley of the shadow of death.', speaker: 'Others' }], { title: 'Psalm talk', summary: 'Comfort in grief' }),
    conversation('c_2', '2026-11-26T09:00:00', ['We talked about lemons and the market.'], { title: 'Market' }),
  ] });
  await index.ready();
  const r = index.search('valley shadow').results;
  assert.equal(r.length, 1);
  assert.equal(r[0].kind, 'conversation'); assert.equal(r[0].conversationId, 'c_1');
  assert.equal(r[0].sessionId, 's1'); assert.equal(r[0].offset, 2); assert.equal(r[0].line, 1);
  assert.equal(r[0].at, T('2026-11-27T20:00:00') + 1000);
  assert.deepEqual(plain(r[0].highlights), [[4, 10], [18, 24]]);
  assert.match(index.search('grief').results[0].snippet, /Comfort in grief/, 'a summary-only match shows the summary');
  assert.equal(index.search('market').results[0].id, 'c_2');
});

test('ranks documents with every query word first, then BM25, newest on ties', async () => {
  const { index } = make({ convs: [
    conversation('c_old', '2025-01-01T10:00:00', ['coffee and bagels']),
    conversation('c_new', '2026-01-01T10:00:00', ['coffee and bagels']),
    conversation('c_one', '2026-06-01T10:00:00', ['coffee coffee coffee coffee only']),
  ] });
  await index.ready();
  const ids = index.search('coffee bagels').results.map(r => r.id);
  assert.deepEqual(ids, ['c_new', 'c_old', 'c_one']);
});

test('exact phrase lines rank above scattered words, and quoted phrases are required', async () => {
  const { index } = make({ convs: [
    conversation('c_scatter', '2026-11-27T10:00:00', ['the verse was long', 'walk by the river']),
    conversation('c_phrase', '2025-11-27T10:00:00', ['go through it verse by verse please']),
  ] });
  await index.ready();
  assert.equal(index.search('verse by verse').results[0].id, 'c_phrase');
  assert.equal(index.search('verse by verse').results[0].phrase, true);
  const quoted = index.search('"verse by verse"');
  assert.deepEqual(quoted.results.map(r => r.id), ['c_phrase']);
  assert.equal(quoted.total, 1, 'the total counts only verified phrase matches');
  assert.equal(quoted.approximate, false);
  assert.deepEqual(index.search('"by the river"').results.map(r => r.id), ['c_scatter']);
});

test('the last word matches as a prefix while typing; earlier words must be whole', async () => {
  const { index } = make({ history: historyStore({ conversations: [{ id: 'lx_1', start: T('2025-01-02T10:00:00'), end: T('2025-01-02T10:05:00'), day: '2025-01-02', title: 'Trip', sections: [{ title: 'Africa', lines: [{ at: 1, end: 2, speaker: 'Nik', text: 'We hiked up Mt. Kilimanjaro' }] }] }] }) });
  await index.ready();
  assert.equal(index.search('kilim').results[0].id, 'lx_1');
  assert.deepEqual(plain(index.search('kilim').results[0].highlights), [[16, 27]]);
  assert.equal(index.search('kilim ').results.length, 0, 'a finished word is not a prefix');
  assert.equal(index.search('hiked kili').results[0].matched, 2);
});

test('imported history: conversations, reminders and Ask chats; source filters', async () => {
  const history = historyStore({
    conversations: [{ id: 'lx_1', start: T('2025-03-01T10:00:00'), end: T('2025-03-01T10:05:00'), day: '2025-03-01', title: 'Groceries', sections: [{ title: '', lines: [{ at: T('2025-03-01T10:01:00'), end: 0, speaker: 'You', text: 'buy lemons today' }] }] }],
    reminders: [{ id: 'lr_1', title: 'Buy lemons', body: 'Remember lemons on Tuesday', createdAt: T('2025-03-02T08:00:00'), status: 'suggested', dueAt: null }],
    chats: [{ id: 'lc_1', createdAt: T('2025-03-03T08:00:00'), summary: 'Lemon recipes', messages: [{ role: 'user', content: 'what can I cook with lemons' }, { role: 'assistant', content: 'Lemon bars.' }] }],
  });
  const { index } = make({ history, convs: [conversation('c_1', '2026-11-27T20:00:00', ['lemons again'])] });
  await index.ready();
  const kinds = index.search('lemons').results.map(r => r.kind).sort();
  assert.deepEqual(kinds, ['chat', 'conversation', 'limitless', 'reminder']);
  assert.deepEqual(index.search('lemons', { filters: { sources: ['reminder'] } }).results.map(r => r.id), ['lr_1']);
  assert.deepEqual(index.search('lemons', { filters: { sources: ['limitless', 'chat'] } }).results.map(r => r.id).sort(), ['lc_1', 'lx_1']);
  assert.deepEqual(index.search('lemons', { filters: { sources: ['pendant'] } }).results.map(r => r.id), ['c_1']);
});

test('date range and speaker filters', async () => {
  const { index } = make({ convs: [
    conversation('c_a', '2026-11-01T10:00:00', [{ text: 'the budget meeting', speaker: 'You' }]),
    conversation('c_b', '2026-11-20T10:00:00', [{ text: 'the budget review', speaker: 'Others' }]),
  ] });
  await index.ready();
  assert.deepEqual(index.search('budget', { filters: { from: '2026-11-10' } }).results.map(r => r.id), ['c_b']);
  assert.deepEqual(index.search('budget', { filters: { to: '2026-11-10' } }).results.map(r => r.id), ['c_a']);
  assert.deepEqual(index.search('budget', { filters: { from: '2026-11-01', to: '2026-11-01' } }).results.map(r => r.id), ['c_a']);
  assert.deepEqual(index.search('budget', { filters: { speaker: 'You' } }).results.map(r => r.id), ['c_a']);
  assert.deepEqual(index.search('budget', { filters: { speaker: 'Others' } }).results.map(r => r.id), ['c_b']);
  assert.equal(index.search('budget', { filters: { speaker: 'Others' } }).results[0].speaker, 'Others');
});

test('a PC meeting is its own source', async () => {
  const { index } = make({ sessions: [{ id: 'm1', source: 'pc' }], convs: [conversation('c_m', '2026-11-27T23:29:00', [{ text: 'try something new for thirty days', speaker: 'Others' }], { sessionId: 'm1' })] });
  await index.ready();
  assert.deepEqual(index.search('thirty days', { filters: { sources: ['pc'] } }).results.map(r => r.id), ['c_m']);
  assert.equal(index.search('thirty days', { filters: { sources: ['pendant'] } }).results.length, 0);
});

test('incremental: only changed conversations are re-indexed; removed ones disappear', async () => {
  const { index, state } = make({ convs: [conversation('c_1', '2026-11-27T10:00:00', ['alpha words']), conversation('c_2', '2026-11-27T11:00:00', ['beta words'])] });
  await index.ready();
  assert.equal(index.search('alpha').results.length, 1);
  const before = index.byKey.get('c:c_2'), added = [];
  const original = index.add.bind(index); index.add = doc => { added.push(doc.id); original(doc); };
  state.convs = [conversation('c_1', '2026-11-27T10:00:00', ['gamma words now']), state.convs[1]];
  assert.equal(index.search('alpha').results.length, 0);
  assert.equal(index.search('gamma').results[0].id, 'c_1');
  assert.deepEqual(added, ['c_1'], 'the unchanged conversation is not re-indexed');
  assert.equal(index.byKey.get('c:c_2'), before);
  state.convs = [state.convs[0]];
  assert.equal(index.search('beta').results.length, 0);
  assert.equal(index.status().documents, 1);
  assert.equal(index.df[index.termIds.get('beta')], 0, 'terms of removed documents no longer count');
  assert.equal(index.expand('bet').length, 0, 'and are not offered as prefix matches');
  index.compact();
  assert.equal(index.post[index.termIds.get('beta')].n, 0, 'compaction drops their postings');
  assert.equal(index.search('gamma').results[0].id, 'c_1');
});

test('history is rebuilt only when a new export is imported', async () => {
  let reads = 0;
  const base = historyStore({ conversations: [{ id: 'lx_1', start: T('2025-01-01T00:00:00'), end: 0, day: '2025-01-01', title: 'Old', sections: [{ title: '', lines: [{ at: 1, end: 1, text: 'first import' }] }] }] });
  const history = { ...base, readAll: () => { reads++; return base.readAll(); } };
  const { index, state } = make({ history });
  await index.ready(); index.search('import'); index.search('first'); await index.ready();
  assert.equal(reads, 1);
  const next = historyStore({ importedAt: 'b', conversations: [{ id: 'lx_2', start: T('2025-02-01T00:00:00'), end: 0, day: '2025-02-01', title: 'New', sections: [{ title: '', lines: [{ at: 1, end: 1, text: 'second import' }] }] }] });
  state.history = next;
  await index.ready();
  assert.deepEqual(index.search('import').results.map(r => r.id), ['lx_2'], 'the old export’s documents are dropped');
});

test('getConversation and getDay return full text with timestamps for Ask and MCP', async () => {
  const { index } = make({ convs: [conversation('c_1', '2026-11-27T20:00:00', [{ text: 'hello there', speaker: 'You' }], { title: 'Hi', summary: 'Greeting' })],
    history: historyStore({ conversations: [{ id: 'lx_1', start: T('2026-11-27T08:00:00'), end: T('2026-11-27T08:01:00'), day: '2026-11-27', title: 'Morning', sections: [{ title: 'Start', lines: [{ at: T('2026-11-27T08:00:10'), end: 0, speaker: 'Nik', text: 'good morning' }] }] }] }) });
  await index.ready();
  const c = index.getConversation('c_1');
  assert.equal(c.kind, 'conversation'); assert.equal(c.summary, 'Greeting');
  assert.deepEqual(plain(c.lines[0]), { at: T('2026-11-27T20:00:00'), text: 'hello there', speaker: 'You', sessionId: 's1', offset: 0 });
  assert.deepEqual(index.getDay('2026-11-27').map(d => d.id), ['lx_1', 'c_1']);
  assert.equal(index.getConversation('nope'), null);
  assert.throws(() => index.getDay('27/11/2026'));
});

test('snippets cut long lines around the first match and keep highlights aligned', () => {
  const long = 'word '.repeat(100) + 'needle here ' + 'tail '.repeat(100);
  const { index } = make();
  const s = makeSnippet(long, index.parse('needle'));
  assert.ok(s.text.length < 240);
  const [a, b] = s.highlights[0];
  assert.equal(s.text.slice(a, b), 'needle');
  assert.ok(s.text.startsWith('… ') && s.text.endsWith(' …'));
});

test('empty and no-result queries', async () => {
  const { index } = make({ convs: [conversation('c_1', '2026-11-27T20:00:00', ['hello'])] });
  await index.ready();
  assert.equal(index.search('').results.length, 0);
  assert.equal(index.search('   ').results.length, 0);
  assert.equal(index.search('zzzzqqq').results.length, 0);
  assert.equal(index.search('"zzzz qqqq"').results.length, 0);
});

test('main process: search and searchItem operations over the real Lifelog conversations', async () => {
  const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), { createRequire } = require('node:module');
  const filename = path.resolve(__dirname, '../electron/main.cjs'), localRequire = createRequire(filename);
  const electron = { app: { isPackaged: false, setAppUserModelId() {}, requestSingleInstanceLock() { return true; }, on() {}, whenReady() { return new Promise(() => {}); }, getVersion() { return 'test'; } } };
  const sandbox = { require: name => (name === 'electron' ? electron : localRequire(name)), __dirname: path.dirname(filename), process: { platform: 'linux', env: {}, arch: process.arch }, Buffer, console, setTimeout, clearTimeout, structuredClone };
  const h = vm.runInNewContext(fs.readFileSync(filename, 'utf8') + '\n({setup(l,v,hs){library=l;vault=v;history=hs||null;},operations})', sandbox, { filename });
  const T0 = T('2026-11-27T20:00:00');
  const session = { id: 's1', title: 'Stored pendant copy', createdAt: new Date(T0).toISOString(), source: 'pendant', captureMode: 'stored', status: 'ready', duration: 60, userEdited: false, audioFormat: 'wav', recordedStart: T0, recordedEnd: T0 + 60000, timeline: [[0, T0]],
    segments: [{ start: 1, end: 4, text: 'Let us plan the garden this spring.' }, { start: 5, end: 9, text: 'Tomatoes need full sun.' }] };
  const library = { settings: {}, sessions: [session], tombstones: [] };
  h.setup(library, { hasAudio: () => true, hasJournal: () => true }, historyStore({ reminders: [{ id: 'lr_9', title: 'Water the garden', body: 'every morning', createdAt: T0 }] }));
  await h.operations.search({ query: '' }); // warms the index
  await new Promise(r => setTimeout(r, 50));
  const r = await h.operations.search({ query: 'tomato sun', filters: { sources: ['pendant'] }, limit: 5 });
  assert.equal(r.results.length, 1);
  assert.equal(r.results[0].kind, 'conversation');
  assert.equal(r.results[0].sessionId, 's1'); assert.equal(r.results[0].offset, 5); assert.equal(r.results[0].line, 1);
  assert.equal((await h.operations.search({ query: 'garden' })).results.length, 2);
  const item = await h.operations.searchItem({ id: 'lr_9' });
  assert.equal(item.kind, 'reminder'); assert.equal(item.lines[0].text, 'every morning');
  assert.equal(await h.operations.searchItem({ id: 5 }), null);
  assert.equal((await h.operations.search({ query: 'x'.repeat(5000), limit: 'all' })).results.length, 0, 'oversized and malformed input is bounded');
  // An edit to a transcript is searchable on the next query.
  session.segments[1].text = 'Peppers need full sun.'; session.userEdited = true;
  assert.equal((await h.operations.search({ query: 'peppers' })).results.length, 1);
  assert.equal((await h.operations.search({ query: 'tomato' })).results.length, 0);
});

test('performance: ~10k conversations, queries well under 100 ms', async () => {
  const vocab = 'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango uniform victor whiskey xray yankee zulu morning coffee meeting project budget family doctor school dinner weekend travel music garden kitchen'.split(' ');
  let seed = 7; const rnd = n => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) % n;
  const sentence = () => Array.from({ length: 12 }, () => vocab[rnd(vocab.length)]).join(' ');
  const conversations = [];
  for (let i = 0; i < 10000; i++) {
    const start = T('2025-01-01T00:00:00') + i * 3600000;
    conversations.push({ id: 'lx_' + i, start, end: start + 600000, day: new Date(start).toISOString().slice(0, 10), title: sentence().slice(0, 40),
      sections: [{ title: '', lines: Array.from({ length: 40 }, (_, j) => ({ at: start + j * 1000, end: 0, speaker: j % 2 ? 'You' : 'Sam', text: sentence() })) }] });
  }
  const { index } = make({ history: historyStore({ conversations }) });
  const t0 = Date.now(); await index.ready(); const build = Date.now() - t0;
  const times = [];
  for (const q of ['coffee budget', 'kilo', 'family dinner weekend', '"morning coffee"', 'garden', 'travel mus', 'doctor school', 'zulu yankee xray']) {
    const r = index.search(q, { limit: 50 }); times.push(r.ms);
    assert.ok(r.results.length > 0, q);
  }
  times.sort((a, b) => a - b);
  console.log(`search perf: build ${build} ms for 10k conversations (400k lines); query median ${times[4].toFixed(1)} ms, max ${times.at(-1).toFixed(1)} ms`);
  assert.ok(times.at(-1) < 100, `slowest query ${times.at(-1)} ms`);
});

test('an edit to an imported Limitless conversation is searchable right away',async()=>{
 const {SearchIndex}=require('../electron/search.cjs');
 let edits={version:1,conversations:{}};
 const start=Date.parse('2026-11-20T18:00:00Z'),conv={id:'L1',title:'Lunch plans',start,end:start+600000,day:'2026-11-20',sections:[{title:'',lines:[{at:start,text:'meet at the bistro',speaker:'Sam'}]}]};
 const history={summary:()=>({importedAt:'x',conversations:1,reminders:0,chats:0}),readAll:()=>({all:new Map([['L1',conv]])}),reminders:()=>[],chats:()=>[],edits:()=>edits};
 const idx=new SearchIndex({conversations:()=>[],sessions:()=>[],history:()=>history});
 idx.refresh();await idx.ready();
 assert.equal(idx.search('bistro').total>0,true);
 edits={version:1,conversations:{L1:{title:'Dinner with Sam',editedAt:'2026-11-28T10:00:00Z',lines:[]}}};
 idx.refresh();await idx.ready();
 assert.equal(idx.search('dinner').total>0,true,'the edited title is indexed');
});
