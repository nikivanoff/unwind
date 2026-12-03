'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { SearchIndex } = require('../electron/search.cjs');
const ask = require('../electron/ask.cjs');
const { Assistant } = require('../electron/assistant.cjs');

const T = s => new Date(s).getTime(); // local time, as the app records it
const NOW = new Date('2026-11-28T15:00:00'); // a Saturday
function conversation(id, start, lines, extra = {}) {
  return { id, start: T(start), end: T(start) + 600000, title: extra.title || 'Untitled', spans: [{ sessionId: 's1', offset: 0, duration: 600, start: T(start) }],
    lines: lines.map((l, i) => ({ at: T(start) + i * 60000, text: typeof l === 'string' ? l : l.text, sessionId: 's1', offset: i * 60, ...(typeof l === 'string' ? {} : { speaker: l.speaker }) })), ...extra };
}
const convs = [
  conversation('c_lease', '2026-11-27T10:00:00', ['Morning, how are you?', { text: 'Dana said the lease renewal is due on December 15.', speaker: 'Others' }, 'I need to call the landlord about the deposit.', 'The rent goes up to 1850 a month.', 'Okay, bye.'], { title: 'Lease renewal with Dana' }),
  conversation('c_dentist', '2026-11-24T16:00:00', ['The dentist moved my cleaning to next Thursday at 3.'], { title: 'Dentist call' }),
  conversation('c_coffee', '2026-11-20T08:30:00', ['We talked about the new espresso machine for the office.'], { title: 'Office coffee' }),
];
async function index() { const i = new SearchIndex({ conversations: () => convs, sessions: () => [{ id: 's1', source: 'pendant' }], history: () => null }); await i.ready(); return i; }

test('dateIntent understands everyday date phrases', () => {
  const d = q => ask.dateIntent(q, NOW);
  assert.deepEqual(d('what happened today').days, ['2026-11-28']);
  assert.deepEqual(d('what did I do yesterday?').days, ['2026-11-27']);
  assert.equal(d('anything this week').days[0], '2026-11-23');
  assert.equal(d('anything this week').days.at(-1), '2026-11-28');
  assert.deepEqual(d('last week').days, ['2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20', '2026-11-21', '2026-11-22']);
  assert.deepEqual(d('last Tuesday').days, ['2026-11-24']);
  assert.deepEqual(d('last Saturday').days, ['2026-11-21'], 'last <today> means a week ago');
  assert.deepEqual(d('on Saturday').days, ['2026-11-28']);
  assert.deepEqual(d('on Nov 20').days, ['2026-11-20']);
  assert.deepEqual(d('20th of November').days, ['2026-11-20']);
  assert.deepEqual(d('Dec 20').days, ['2025-12-20'], 'a future date without a year is last year');
  assert.deepEqual(d('2026-11-03').days, ['2026-11-03']);
  assert.deepEqual(d('3 days ago').days, ['2026-11-25']);
  assert.equal(d('what about the lease'), null);
  assert.equal(d('may I ask'), null, '"may" alone is not a date');
});

test('queryWords keeps content words only', () => {
  assert.deepEqual(ask.queryWords('What did Dana say about the lease yesterday?'), ['dana', 'lease']);
  assert.deepEqual(ask.queryWords('when is my dentist appointment on Tuesday'), ['dentist', 'appointment']);
});

test('stripThink removes reasoning, including an unfinished block', () => {
  assert.equal(ask.stripThink('<think>hmm\nlet me see</think>\n\nThe answer [1].'), 'The answer [1].');
  assert.equal(ask.stripThink('Partial <think>still thinking'), 'Partial ');
  assert.equal(ask.stripThink('<think></think>Ok'), 'Ok');
});

test('retrieve finds the right lines, numbers them, and respects the date and budget', async () => {
  const i = await index();
  const r = ask.retrieve(i, 'What did Dana say about the lease yesterday?', { now: NOW });
  assert.equal(r.intent.label, 'yesterday');
  assert.match(ask.retrieve({ search: () => ({ results: [{ id: 'x', line: 0 }], total: 1 }), getConversation: () => ({ id: 'x', start: 0, lines: [{ at: 0, text: 'hello lease', speaker: '0' }] }), getDay: () => [] }, 'lease', { now: NOW }).context, /Speaker 1: hello/, 'numbered Limitless speakers read as in Lifelog');
  assert.equal(r.conversations, 1);
  assert.ok(r.excerpts.every(e => e.conversationId === 'c_lease'));
  const lease = r.excerpts.find(e => /December 15/.test(e.text));
  assert.ok(lease, 'the matching line is included');
  assert.equal(lease.speaker, 'Others'); assert.equal(lease.line, 1); assert.equal(lease.sessionId, 's1'); assert.equal(lease.offset, 60);
  assert.match(r.context, /### Lease renewal with Dana — Fri, Nov 27, 2026/);
  assert.match(r.context, new RegExp(`\\[${lease.n}\\] \\d{1,2}:\\d\\d [AP]M Others: Dana said`));
  assert.deepEqual(r.excerpts.map(e => e.n), r.excerpts.map((_, k) => k + 1), 'numbers are 1..n');
  // A whole-day question with no words reads that day's conversations.
  const day = ask.retrieve(i, 'Summarize Tuesday', { now: NOW });
  assert.equal(day.conversations, 1); assert.equal(day.excerpts[0].conversationId, 'c_dentist');
  // Nothing on that day with those words falls back to everything.
  const wide = ask.retrieve(i, 'espresso machine today', { now: NOW });
  assert.equal(wide.excerpts[0]?.conversationId, 'c_coffee');
  // A follow-up borrows the previous question's words.
  // Words that only start like a month are searched; a month is dropped only inside a date (Ask eval 2026-12-02).
  assert.deepEqual(ask.queryWords('What did Maya say about the marketing decision?'), ['maya', 'marketing', 'decision']);
  assert.deepEqual(ask.queryWords('What did Julia say about the novel?'), ['julia', 'novel']);
  assert.deepEqual(ask.queryWords('Where are we going in March?'), ['march']);
  assert.deepEqual(ask.queryWords('What did I say on Nov 20th, 2026 about the octopus?'), ['octopus']);
  assert.deepEqual(ask.queryWords('What happened yesterday?'), []);
  // Parts of today.
  const morning = ask.dateIntent('What happened this morning?', NOW);
  assert.equal(morning.label, 'this morning'); assert.equal(new Date(morning.to).getHours(), 11); assert.deepEqual(morning.days, ['2026-11-28']);
  assert.equal(new Date(ask.dateIntent('this afternoon', NOW).from).getHours(), 12);
  assert.equal(new Date(ask.dateIntent('tonight', NOW).from).getHours(), 17);
  assert.equal(ask.dateIntent('today', NOW).label, 'today');
  // "it/that/she/and" mark a follow-up (the pattern once held a backspace byte instead of \b and never matched).
  assert.deepEqual(ask.retrieve(i, 'When is it due?', { now: NOW, previousQuestions: ['What did Dana say about the lease?'] }).words, ['due', 'dana', 'lease']);
  assert.deepEqual(ask.retrieve(i, 'and the rent?', { now: NOW, previousQuestions: ['what did Dana say about the lease'] }).words, ['rent', 'dana', 'lease']);
  const follow = ask.retrieve(i, 'and the rent?', { now: NOW, previousQuestions: ['what did Dana say about the lease'] });
  assert.ok(follow.excerpts.some(e => /1850/.test(e.text)));
  const todo = ask.retrieve(i, 'And what am I supposed to do about it?', { now: NOW, previousQuestions: ['What did Dana say about the lease yesterday?'] });
  assert.equal(todo.intent.label, 'yesterday', 'a follow-up keeps the earlier days'); assert.ok(todo.excerpts.some(e => /landlord/.test(e.text)));
  assert.equal(ask.retrieve(i, 'What did I say about the Tesla?', { now: NOW, previousQuestions: ['When is my dentist appointment?'] }).excerpts.length, 0, 'a new topic does not borrow');
  // A tiny budget still returns something but stays within it.
  const tiny = ask.retrieve(i, 'lease landlord deposit rent dentist espresso', { now: NOW, budgetTokens: 100 });
  assert.ok(tiny.context.length <= 1500 + 200);
  assert.equal(ask.retrieve(i, 'zebras', { now: NOW }).excerpts.length, 0);
});

test('buildMessages puts rules, history and excerpts in place; citations map back to moments', async () => {
  const i = await index();
  const r = ask.retrieve(i, 'What did Dana say about the lease?', { now: NOW });
  const msgs = ask.buildMessages('What did Dana say about the lease?', r, [{ role: 'user', content: 'hi' }, { role: 'assistant', content: '<think>x</think>Hello [2]' }], NOW);
  assert.equal(msgs[0].role, 'system'); assert.match(msgs[0].content, /ONLY the numbered excerpts/); assert.match(msgs[0].content, /Saturday, November 28, 2026/);
  assert.deepEqual(msgs[2], { role: 'assistant', content: 'Hello ' }, 'old answers lose think blocks and citation numbers');
  assert.match(msgs.at(-1).content, /Excerpts from 1 conversation \(/); assert.match(msgs.at(-1).content, /Question: What did Dana say about the lease\?$/);
  const n = r.excerpts.find(e => /December 15/.test(e.text)).n;
  const cites = ask.citations(`The lease is due December 15 [${n}][${n}] and [99].`, r.excerpts);
  assert.equal(cites.length, 1, 'duplicates and unknown numbers are dropped');
  assert.equal(cites[0].conversationId, 'c_lease'); assert.equal(cites[0].line, 1); assert.equal(cites[0].sessionId, 's1');
  const none = ask.buildMessages('zebras?', ask.retrieve(i, 'zebras', { now: NOW }), [], NOW);
  assert.match(none.at(-1).content, /No matching excerpts/);
});

// A tiny OpenAI-compatible server that streams, for complete() and Assistant.
function fakeLlm(handler) {
  const server = http.createServer((req, res) => { let body = ''; req.on('data', c => { body += c; }); req.on('end', () => handler(req, res, body ? JSON.parse(body) : null)); });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, endpoint: `http://127.0.0.1:${server.address().port}/v1` })));
}
const stream = (res, parts, delay = 0) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  let k = 0; const next = () => { if (k >= parts.length) { res.end('data: [DONE]\n\n'); return; } res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: parts[k++] } }] })}\n\n`); setTimeout(next, delay); }; next();
};

test('complete streams deltas, strips think blocks, and maps errors', async () => {
  const { server, endpoint } = await fakeLlm((req, res, body) => {
    if (body.model === 'missing') { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'Model not found' } })); return; }
    if (body.model === 'json') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { content: 'plain [1]' } }] })); return; }
    if (body.model === 'strict' && 'reasoning_effort' in body) { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'Unrecognized field reasoning_effort' } })); return; }
    if (body.model === 'thinker') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'hmm' } }] })}

`); res.end(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'length' }] })}

data: [DONE]

`); return; }
    assert.equal(body.stream, true); if (body.model === 'm') assert.equal(body.reasoning_effort, 'none', 'reasoning is turned off');
    stream(res, ['<think>plan', '</think>The ', 'answer [1].']);
  });
  try {
    const seen = [];
    assert.equal(await ask.complete(endpoint, 'm', [], { onDelta: t => seen.push(t) }), 'The answer [1].');
    assert.ok(seen.every(t => !t.includes('think') && !t.includes('plan')));
    assert.equal(await ask.complete(endpoint, 'json', []), 'plain [1]');
    await assert.rejects(ask.complete(endpoint, 'missing', []), /could not load missing/);
    assert.equal(await ask.complete(endpoint, 'strict', []), 'The answer [1].', 'a server that rejects reasoning_effort is asked again without it');
    await assert.rejects(ask.complete(endpoint, 'thinker', []), /spent its whole answer reasoning/);
  } finally { server.close(); }
  await assert.rejects(ask.complete('http://127.0.0.1:9/v1', 'm', []), /No local AI server is running/);
  await assert.rejects(ask.complete('http://example.com/v1', 'm', []), /./, 'only local servers are allowed');
});

function assistant(extra = {}) {
  const lib = { settings: { aiEndpoint: 'http://127.0.0.1:1/v1', aiModel: 'tiny' } };
  const events = []; let saves = 0;
  const idx = new SearchIndex({ conversations: () => convs, sessions: () => [{ id: 's1', source: 'pendant' }], history: () => null });
  const a = new Assistant({ library: () => lib, save: () => { saves++; }, searchIndex: () => idx, history: () => ({ chats: () => [{ id: 'lc_1', createdAt: T('2025-05-01T10:00:00'), summary: 'Old Limitless chat', messages: [{ role: 'user', content: 'old q' }, { role: 'assistant', content: 'old a' }] }] }), reminders: async () => [], send: e => events.push(e), now: () => NOW, contextBudget: async () => 4000, ...extra });
  return { a, lib, events, saves: () => saves };
}

test('Assistant answers in the background, saves the chat with citations, and keeps follow-up context', async () => {
  const prompts = [];
  const { a, lib, events } = assistant({ complete: async (endpoint, model, messages, { onDelta }) => {
    prompts.push(messages);
    const n = /\[(\d+)\][^\n]*December 15/.exec(messages.at(-1).content)?.[1] || '1';
    onDelta('Dana said'); onDelta(`Dana said the renewal is due December 15 [${n}].`);
    return `Dana said the renewal is due December 15 [${n}].`;
  } });
  const first = a.sendQuestion({ question: 'What did Dana say about the lease?' });
  await first.promise;
  assert.deepEqual(events.map(e => e.phase).filter((p, i, all) => all.indexOf(p) === i), ['searching', 'reading', 'answering', 'done']);
  const chat = lib.askChats[0];
  assert.equal(chat.id, first.chatId); assert.equal(chat.title, 'What did Dana say about the lease?');
  assert.equal(chat.messages.length, 2); assert.equal(chat.messages[1].citations[0].conversationId, 'c_lease');
  await a.sendQuestion({ chatId: first.chatId, question: 'and the rent?' }).promise;
  assert.equal(prompts[1].filter(m => m.role !== 'system').length, 3, 'the follow-up carries the earlier turn');
  assert.match(prompts[1].at(-1).content, /1850/, 'the follow-up retrieves with the earlier words');
  const list = a.list();
  assert.equal(list.chats[0].turns, 2); assert.equal(list.imported[0].readOnly, true); assert.equal(list.imported[0].title, 'Old Limitless chat');
  assert.equal(a.get('lc_1').readOnly, true);
  assert.throws(() => a.sendQuestion({ chatId: 'lc_1', question: 'x' }), /no longer exists/, 'imported chats are read-only');
  a.remove(first.chatId); assert.equal(lib.askChats.length, 0);
});

test('Assistant reports missing model, errors and Stop clearly', async () => {
  const { a, lib, events } = assistant({ complete: (e, m, msgs, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('Stopped.'), { stopped: true })))) });
  const run = a.sendQuestion({ question: 'lease?' });
  assert.throws(() => a.sendQuestion({ chatId: run.chatId, question: 'again' }), /Still answering/);
  await new Promise(r => setTimeout(r, 20));
  a.stop(run.chatId); await run.promise;
  assert.equal(lib.askChats[0].messages.at(-1).error, 'Stopped.'); assert.equal(events.at(-1).phase, 'error');
  const failing = assistant({ complete: async () => { throw new Error('No local AI server is running at that address.'); } });
  await failing.a.sendQuestion({ question: 'lease?' }).promise;
  assert.match(failing.lib.askChats[0].messages[1].error, /No local AI server/);
  const none = assistant(); none.lib.settings.aiModel = '';
  assert.throws(() => none.a.sendQuestion({ question: 'hi' }), /Settings → Local AI/);
  assert.throws(() => a.sendQuestion({ question: '   ' }), /Type a question/);
});

test('Assistant MCP settings: token shown once, only its hash stored, regenerate replaces it', async () => {
  const { a, lib } = assistant();
  const on = await a.configureMcp({ enabled: true });
  try {
    assert.match(on.token, /^plk_[A-Za-z0-9_-]{43}$/); assert.equal(on.running, true);
    assert.ok(!JSON.stringify(lib).includes(on.token), 'the token itself is never stored');
    assert.equal(lib.mcp.tokenHash.length, 64);
    assert.equal((await a.configureMcp({ enabled: true })).token, undefined, 'turning it on again does not reveal a token');
    const again = await a.regenerateToken();
    assert.notEqual(again.token, on.token); assert.equal(again.running, true);
    await assert.rejects(a.configureMcp({ enabled: true, port: 80 }), /between 1024/);
  } finally {
    const off = await a.configureMcp({ enabled: false });
    assert.equal(off.running, false); assert.equal(off.enabled, false);
  }
});
