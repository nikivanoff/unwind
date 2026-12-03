'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { localEndpoint, parseAnswer, clean, promptLines, AiQueue, applyAi, linesHash, aiReminderId, analyze, resolveDue } = require('../electron/ai.cjs');

const conversation = (id, texts, extra = {}) => ({ id, start: Date.UTC(2026, 10, 26, 17), end: Date.UTC(2026, 10, 26, 17, 5), transcribed: true, lines: texts.map((text, i) => ({ at: Date.UTC(2026, 10, 26, 17) + i * 1000, text, sessionId: 's', offset: i })), ...extra });

test('only servers on this computer are accepted', () => {
  assert.equal(localEndpoint('http://127.0.0.1:1234/v1/'), 'http://127.0.0.1:1234/v1');
  assert.equal(localEndpoint('http://localhost:11434/v1'), 'http://localhost:11434/v1');
  assert.equal(localEndpoint(''), 'http://127.0.0.1:1234/v1');
  for (const bad of ['https://api.openai.com/v1', 'http://192.168.1.5:1234/v1', 'http://127.0.0.1.evil.com/v1', 'file:///c:/x', 'http://user:pw@localhost:1234', 'not a url'])
    assert.throws(() => localEndpoint(bad), /this computer|local server/, bad);
});

test('answers are read from content or from a reasoning field', () => {
  assert.deepEqual(parseAnswer({ content: 'Sure: {"title":"A"} done' }), { title: 'A' });
  assert.deepEqual(parseAnswer({ content: '', reasoning_content: '{"title":"B"}' }), { title: 'B' });
  assert.throws(() => parseAnswer({ content: 'no json here' }), /not valid JSON/);
});

test('model output is cleaned and bounded', () => {
  const out = clean({ title: '  "Weekend plans and car registration."  ', summary: 'S', sections: [{ title: 'Later', startLine: 9 }, { title: 'Start', startLine: 2 }, { title: 'Dup', startLine: 2 }, { title: '', startLine: 1 }, { title: 'Bad', startLine: -3 }], actionItems: [{ text: 'Book hotel', due: '' }, { text: '' }] }, 5);
  assert.equal(out.title, 'Weekend plans and car registration.');
  assert.deepEqual(out.sections, [{ title: 'Start', startLine: 0 }, { title: 'Later', startLine: 4 }]);
  assert.deepEqual(out.actionItems, [{ text: 'Book hotel' }]);
  assert.throws(() => clean({ title: '' }, 3), /no title/);
});

test('long transcripts are sampled evenly and keep their original line numbers', () => {
  const short = promptLines([{ text: 'a' }, { text: 'b' }]);
  assert.equal(short.text, '[0] a\n[1] b'); assert.equal(short.sampled, false);
  const long = promptLines(Array.from({ length: 2000 }, (_, i) => ({ text: `line ${i} ` + 'x'.repeat(60) })));
  assert.equal(long.sampled, true);
  assert.ok(long.text.length <= 9800, String(long.text.length));
  assert.match(long.text, /^\[0\] line 0/);
  assert.ok(/\[1\d{3}\] line 1\d{3}/.test(long.text), 'late lines keep their own numbers');
});

test('the queue analyzes each transcribed conversation once and refreshes when the transcript changes', async () => {
  const calls = [];
  const realFetch = global.fetch;
  global.fetch = async (url, init) => { calls.push(JSON.parse(init.body)); return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ title: `Title ${calls.length}`, summary: 'Sum', sections: [{ title: 'Only', startLine: 0 }], actionItems: [{ text: 'Call Dana' }] }) } }] }) }; };
  try {
    const library = { settings: { aiEnabled: true, aiModel: 'm' }, ai: {} };
    let conversations = [conversation('c1', ['hello there', 'book the hotel']), conversation('c2', ['x', 'y'], { imported: true }), conversation('c3', ['only one line'])];
    let saves = 0;
    const queue = new AiQueue({ library: () => library, conversations: () => conversations, persist: () => saves++, changed: () => {} });
    queue.kick(); await queue.running;
    assert.deepEqual(Object.keys(library.ai), ['c1'], 'imported and one-line conversations are skipped');
    assert.equal(calls.length, 1); assert.equal(calls[0].model, 'm'); assert.match(calls[0].messages[1].content, /\[1\] book the hotel/);
    queue.kick(); await queue.running;
    assert.equal(calls.length, 1, 'unchanged transcript is not analyzed again');
    conversations = [conversation('c1', ['hello there', 'book the hotel', 'and call Dana'])];
    queue.kick(); await queue.running;
    assert.equal(calls.length, 2); assert.equal(library.ai.c1.title, 'Title 2'); assert.equal(saves, 2);
    const shown = applyAi([conversation('c1', ['hello there', 'book the hotel', 'and call Dana'])], library.ai)[0];
    assert.equal(shown.title, 'Title 2'); assert.equal(shown.lines[0].section, 'Only'); assert.deepEqual(shown.actionItems, [{ text: 'Call Dana' }]);
    const stale = applyAi([conversation('c1', ['edited transcript', 'b'], { title: 'Original' })], library.ai)[0];
    assert.equal(stale.title, 'Original', 'results for an older transcript are not shown');
    library.settings.aiEnabled = false; conversations = [conversation('c9', ['a', 'b'])];
    queue.kick(); await queue.running;
    assert.equal(calls.length, 2, 'nothing runs while local AI is off');
    assert.equal(linesHash([{ text: 'a' }]), linesHash([{ text: 'a' }]));
  } finally { global.fetch = realFetch; }
});

test('a server that is not running stops the queue with a clear message', async () => {
  const realFetch = global.fetch;
  global.fetch = async () => { const e = new TypeError('fetch failed'); e.cause = { code: 'ECONNREFUSED' }; throw e; };
  try {
    const library = { settings: { aiEnabled: true, aiModel: 'm' }, ai: {} };
    const queue = new AiQueue({ library: () => library, conversations: () => [conversation('c1', ['a', 'b']), conversation('c2', ['c', 'd'])], persist: () => {}, changed: () => {} });
    queue.kick(); await queue.running;
    assert.match(queue.lastError, /No local AI server is running/);
    assert.equal(queue.snapshot().queued, 2);
  } finally { global.fetch = realFetch; }
});

const answer = title => ({ ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ title, summary: 'Sum', sections: [{ title: 'Only', startLine: 0 }], actionItems: [] }) } }] }) });

test('server outages pause the queue without spending any conversation\'s retries, then resume', async () => {
  const realFetch = global.fetch;
  let down = 3, calls = 0;
  global.fetch = async () => { calls++; if (down-- > 0) { if (down === 1) return { ok: false, status: 503 }; const e = new TypeError('fetch failed'); e.cause = { code: 'ECONNREFUSED' }; throw e; } return answer('Back'); };
  try {
    const library = { settings: { aiEnabled: true, aiModel: 'm' }, ai: {} };
    const timers = [];
    const queue = new AiQueue({ library: () => library, conversations: () => [conversation('c1', ['a', 'b'])], persist: () => {}, changed: () => {}, setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimer: () => {} });
    for (let i = 0; i < 3; i++) {
      queue.kick(); await queue.running;
      assert.equal(timers.length, i + 1, 'a pause timer is set'); assert.equal(queue.failed.get('c1'), undefined, 'no retry budget used');
      queue.kick(); assert.equal(queue.running, null, 'no work while paused');
      timers[i].fn(); await queue.running;
    }
    assert.ok(timers[1].ms > timers[0].ms, 'the pause grows');
    assert.equal(library.ai.c1.title, 'Back', 'resumed by itself after the outage');
    assert.equal(calls, 4); assert.equal(queue.lastError, '');
  } finally { global.fetch = realFetch; }
});

test('a result is not stored for a conversation deleted while the model ran', async () => {
  const realFetch = global.fetch;
  let conversations = [conversation('c1', ['a', 'b'])];
  global.fetch = async () => { conversations = []; return answer('Late'); };
  try {
    const library = { settings: { aiEnabled: true, aiModel: 'm' }, ai: {} };
    let saves = 0;
    const queue = new AiQueue({ library: () => library, conversations: () => conversations, persist: () => saves++, changed: () => {} });
    queue.kick(); await queue.running;
    assert.deepEqual(library.ai, {}); assert.equal(saves, 0);
  } finally { global.fetch = realFetch; }
});

test('AI titles never replace an imported file name or an edited title', () => {
  const lines = ['hello there', 'book the hotel'];
  const store = c => ({ [c.id]: { title: 'AI title', summary: 'Sum', sections: [], actionItems: [{ text: 'Book' }], hash: linesHash(c.lines), model: 'm', at: 'x' } });
  const withSpan = (sid, extra) => conversation('c_' + sid + '_0', lines, { spans: [{ sessionId: sid, offset: 0 }], ...extra });
  const imported = withSpan('imp', { title: 'Board meeting.m4a' });
  const [i] = applyAi([imported], store(imported), [{ id: 'imp', source: 'import', title: 'Board meeting.m4a' }]);
  assert.equal(i.title, 'Board meeting.m4a'); assert.equal(i.summary, 'Sum'); assert.deepEqual(i.actionItems, [{ text: 'Book' }]);
  const edited = withSpan('p1', { title: 'Derived' });
  assert.equal(applyAi([edited], store(edited), [{ id: 'p1', source: 'pendant', title: 'Mine', titleEdited: true }])[0].title, 'Derived');
  const plain = withSpan('p2', { title: 'Derived' });
  assert.equal(applyAi([plain], store(plain), [{ id: 'p2', source: 'pendant', title: 'Stored pendant copy' }])[0].title, 'AI title');
});

test('AI reminder ids depend only on the first recording and the action text', () => {
  assert.equal(aiReminderId('s1', 'Book  the hotel'), aiReminderId('s1', 'book the hotel'));
  assert.notEqual(aiReminderId('s1', 'Book the hotel'), aiReminderId('s2', 'Book the hotel'));
  assert.match(aiReminderId('s1', 'x'), /^ai_[0-9a-f]{20}$/);
});

test('a conversation that keeps timing out is skipped after two tries instead of blocking the queue', async () => {
  const realFetch = global.fetch;
  const seen = [];
  global.fetch = async (url, init) => {
    if (url.endsWith('/models')) return { ok: true, json: async () => ({ data: [{ id: 'm' }] }) }; // the server itself is answering
    const body = JSON.parse(init.body);
    seen.push(body.messages[1].content.includes('slow') ? 'slow' : 'fast');
    if (body.messages[1].content.includes('slow')) { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ title: 'Fine', summary: '', sections: [], actionItems: [] }) } }] }) };
  };
  try {
    const library = { settings: { aiEnabled: true, aiModel: 'm' }, ai: {} };
    const conversations = [conversation('slow', ['slow transcript', 'b']), conversation('fast', ['fast transcript', 'b'])];
    const queue = new AiQueue({ library: () => library, conversations: () => conversations, persist: () => {}, changed: () => {} });
    queue.kick(); await queue.running;
    assert.deepEqual(seen, ['slow', 'slow', 'fast']);
    assert.equal(library.ai.fast.title, 'Fine');
    assert.equal(queue.retryAt, null, 'a timeout does not pause the whole queue');
  } finally { global.fetch = realFetch; }
});

const fakeTimers = () => { const timers = []; return { timers, setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimer: () => {} }; };
const hang = () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; };

test('a hung server pauses the queue instead of charging every conversation a timeout', async () => {
  const realFetch = global.fetch;
  let modelsAnswer = false, chatAnswer = false; const chats = [];
  global.fetch = async (url, init) => {
    if (url.endsWith('/models')) { if (modelsAnswer) return { ok: true, json: async () => ({ data: [] }) }; hang(); }
    chats.push(JSON.parse(init.body).messages[1].content.match(/\[0\] (\w+)/)[1]);
    if (!chatAnswer) hang();
    return answer('Back');
  };
  try {
    const library = { settings: { aiEnabled: true, aiModel: 'm' }, ai: {} };
    const conversations = ['one', 'two', 'three'].map(t => conversation(t, [t, 'b']));
    const { timers, setTimer, clearTimer } = fakeTimers();
    const queue = new AiQueue({ library: () => library, conversations: () => conversations, persist: () => {}, changed: () => {}, setTimer, clearTimer });
    queue.kick(); await queue.running;
    assert.deepEqual(chats, ['one'], 'a timeout plus an unanswered /models is an outage');
    assert.equal(timers.length, 1); assert.equal(queue.failed.size, 0, 'nobody is charged');
    modelsAnswer = true; timers[0].fn(); await queue.running; // /models answers but every chat hangs
    assert.deepEqual(chats, ['one', 'one', 'one', 'two', 'two', 'three'], 'three different transcripts timing out in a row means a stuck model');
    assert.equal(timers.length, 2); assert.ok(timers[1].ms > timers[0].ms, 'the pause grows');
    timers[1].fn(); await queue.running;
    assert.deepEqual(chats.slice(6), ['three'], 'still stuck: pause again after one try, charging nothing more');
    assert.equal(timers.length, 3); assert.ok(timers[2].ms > timers[1].ms);
    chatAnswer = true; timers[2].fn(); await queue.running;
    assert.deepEqual(Object.keys(library.ai).sort(), ['one', 'three', 'two'], 'resumes by itself once the server answers');
    assert.equal(queue.outages, 0); assert.equal(queue.timedOut.size, 0, 'a success resets the outage tracking');
  } finally { global.fetch = realFetch; }
});

test('a conversation whose prompt keeps crashing the model is skipped after three 5xx answers', async () => {
  const realFetch = global.fetch;
  let modelsOk = false; const chats = [];
  global.fetch = async (url, init) => {
    if (url.endsWith('/models')) return modelsOk ? { ok: true, json: async () => ({ data: [] }) } : { ok: false, status: 503 };
    const which = JSON.parse(init.body).messages[1].content.includes('crash') ? 'crash' : 'fine'; chats.push(which);
    return which === 'crash' ? { ok: false, status: 500 } : answer('Fine');
  };
  try {
    const library = { settings: { aiEnabled: true, aiModel: 'm' }, ai: {} };
    const conversations = [conversation('crash', ['crash me', 'b']), conversation('fine', ['fine', 'b'])];
    const { timers, setTimer, clearTimer } = fakeTimers();
    const queue = new AiQueue({ library: () => library, conversations: () => conversations, persist: () => {}, changed: () => {}, setTimer, clearTimer });
    queue.kick(); await queue.running; timers[0].fn(); await queue.running; timers[1].fn(); await queue.running;
    assert.equal(timers.length, 3, 'while /models also fails it is a whole-server outage: keep waiting');
    assert.equal(queue.failed.get('crash'), undefined);
    modelsOk = true; timers[2].fn(); await queue.running;
    assert.deepEqual(chats, ['crash', 'crash', 'crash', 'crash', 'fine']);
    assert.equal(timers.length, 3, 'no further pause once the bad conversation is skipped');
    assert.equal(library.ai.fine.title, 'Fine'); assert.equal(library.ai.crash, undefined);
    assert.equal(queue.snapshot().queued, 0, 'the crashing conversation is no longer queued');
  } finally { global.fetch = realFetch; }
});

test('a connection reset mid-request is treated as the server being down', async () => {
  const realFetch = global.fetch;
  const errors = [
    () => { const e = new TypeError('fetch failed'); e.cause = { code: 'ECONNRESET' }; return e; },
    () => { const e = new TypeError('terminated'); e.cause = { code: 'UND_ERR_SOCKET', message: 'other side closed' }; return e; },
    () => { const e = new Error('read ECONNRESET'); e.code = 'ECONNRESET'; return e; },
    () => { const e = new TypeError('fetch failed'); e.cause = { code: 'UND_ERR_CLOSED' }; return e; },
  ];
  try {
    for (const make of errors) {
      global.fetch = async () => { throw make(); };
      await assert.rejects(analyze('http://127.0.0.1:1234/v1', 'm', conversation('c1', ['a', 'b'])), /No local AI server/, make().message);
    }
    global.fetch = async () => { throw errors[0](); };
    const library = { settings: { aiEnabled: true, aiModel: 'm' }, ai: {} };
    const { timers, setTimer, clearTimer } = fakeTimers();
    const queue = new AiQueue({ library: () => library, conversations: () => [conversation('c1', ['a', 'b'])], persist: () => {}, changed: () => {}, setTimer, clearTimer });
    queue.kick(); await queue.running;
    assert.equal(timers.length, 1, 'the queue pauses'); assert.equal(queue.failed.get('c1'), undefined, 'no retry budget used');
  } finally { global.fetch = realFetch; }
});

test('two slow transcripts next to each other never starve the conversations behind them', async () => {
  const realFetch = global.fetch;
  const chat = [];
  global.fetch = async (url, init) => {
    if (String(url).endsWith('/models')) return { ok: true, json: async () => ({ data: [{ id: 'm' }] }) };
    const text = JSON.parse(init.body).messages[1].content;
    const who = text.includes('slowA') ? 'A' : text.includes('slowB') ? 'B' : 'C';
    chat.push(who);
    if (who !== 'C') { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ title: 'Done', summary: '', sections: [], actionItems: [] }) } }] }) };
  };
  try {
    const library = { settings: { aiEnabled: true, aiModel: 'm' }, ai: {} };
    const conversations = [conversation('A', ['slowA', 'x']), conversation('B', ['slowB', 'x']), conversation('C', ['fastC', 'x'])];
    const timers = [];
    const queue = new AiQueue({ library: () => library, conversations: () => conversations, persist: () => {}, changed: () => {}, setTimer: (fn) => { timers.push(fn); return { unref() {} }; }, clearTimer: () => {} });
    for (let round = 0; round < 6 && !library.ai.C; round++) { queue.kick(); await queue.running; const fire = timers.shift(); if (fire) fire(); await queue.running; }
    assert.equal(library.ai.C?.title, 'Done', `C is analyzed (calls: ${chat.join(',')})`);
    assert.ok(chat.filter(x => x === 'A').length <= 2 && chat.filter(x => x === 'B').length <= 2, 'each slow transcript is tried at most twice');
  } finally { global.fetch = realFetch; }
});

const refused = (status, body) => ({ ok: false, status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });

test('a model LM Studio failed to load is explained and waited out without charging any conversation', async () => {
  const realFetch = global.fetch;
  const bodies = [
    { error: { message: 'Failed to load model "qwen/qwen3.5-9b". Error: Operation canceled.' } },
    { error: 'No models loaded. Please load a model in the developer page or use the `lms load` command.' },
    { error: { message: 'model "qwen/qwen3.5-9b" not found, try pulling it first', type: 'invalid_request_error' } },
  ];
  let failures = 0, chats = 0;
  global.fetch = async () => { chats++; return failures < 3 ? refused(400, bodies[failures++]) : answer('Loaded'); };
  try {
    const library = { settings: { aiEnabled: true, aiModel: 'qwen/qwen3.5-9b' }, ai: {} };
    const { timers, setTimer, clearTimer } = fakeTimers();
    const queue = new AiQueue({ library: () => library, conversations: () => ['a', 'b'].map(t => conversation(t, [t, 'x'])), persist: () => {}, changed: () => {}, setTimer, clearTimer });
    for (let i = 0; i < 3; i++) {
      if (i === 0) queue.kick();
      await queue.running;
      assert.equal(queue.lastError, 'LM Studio could not load qwen/qwen3.5-9b. Open LM Studio and load the model, or pick another model.');
      assert.equal(timers.length, i + 1, 'a load failure pauses with a retry timer instead of stopping until Try again');
      assert.equal(queue.failed.size, 0, 'no conversation is charged or skipped');
      assert.equal(queue.snapshot().queued, 2); assert.ok(queue.snapshot().retryAt > 0);
      timers[i].fn();
    }
    await queue.running;
    assert.ok(timers[1].ms > timers[0].ms && timers[2].ms > timers[1].ms, 'the delay grows like an outage');
    assert.deepEqual(Object.keys(library.ai).sort(), ['a', 'b'], 'resumes by itself once the model loads');
    assert.equal(chats, 5); assert.equal(queue.lastError, '');
  } finally { global.fetch = realFetch; }
});

test('the model-load retry delay is capped like a server outage', async () => {
  const realFetch = global.fetch;
  global.fetch = async () => refused(400, { error: { message: 'Failed to load model "m". Error: Operation canceled.' } });
  try {
    const library = { settings: { aiEnabled: true, aiModel: 'm' }, ai: {} };
    const { timers, setTimer, clearTimer } = fakeTimers();
    const queue = new AiQueue({ library: () => library, conversations: () => [conversation('a', ['a', 'x'])], persist: () => {}, changed: () => {}, setTimer, clearTimer });
    queue.kick();
    for (let i = 0; i < 8; i++) { await queue.running; timers.at(-1).fn(); }
    await queue.running;
    assert.equal(timers.length, 9); assert.equal(timers.at(-1).ms, 300000); assert.equal(Math.max(...timers.map(t => t.ms)), 300000);
    assert.equal(queue.failed.size, 0);
  } finally { global.fetch = realFetch; }
});

test('other refused requests show the server\'s reason and still stop until Try again', async () => {
  const realFetch = global.fetch;
  let chats = 0;
  global.fetch = async () => { chats++; return refused(400, { error: { message: "'response_format.type' must be 'json_schema' or 'text'." } }); };
  try {
    const library = { settings: { aiEnabled: true, aiModel: 'm' }, ai: {} };
    const { timers, setTimer, clearTimer } = fakeTimers();
    const queue = new AiQueue({ library: () => library, conversations: () => [conversation('a', ['a', 'x']), conversation('b', ['b', 'x'])], persist: () => {}, changed: () => {}, setTimer, clearTimer });
    queue.kick(); await queue.running;
    assert.equal(queue.lastError, "The local AI server answered 400: 'response_format.type' must be 'json_schema' or 'text'.");
    assert.equal(timers.length, 0, 'not retried by itself'); assert.equal(chats, 1); assert.equal(queue.failed.get('a'), 1);
    global.fetch = async () => refused(404, 'Not Found');
    await assert.rejects(analyze('http://127.0.0.1:1234/v1', 'm', conversation('c', ['a', 'b'])), { message: 'The local AI server answered 404.' }, 'a body that is not JSON adds nothing');
    global.fetch = async () => ({ ok: false, status: 400 });
    await assert.rejects(analyze('http://127.0.0.1:1234/v1', 'm', conversation('c', ['a', 'b'])), { message: 'The local AI server answered 400.' }, 'no readable body');
    await assert.rejects(analyze('http://192.168.1.5:1234/v1', 'm', conversation('c', ['a', 'b'])), /this computer/, 'still loopback only');
  } finally { global.fetch = realFetch; }
});

test('the prompt asks for specific, self-contained action items and vague ones are dropped', async () => {
  const realFetch = global.fetch;
  let prompt = '';
  global.fetch = async (url, init) => { prompt = JSON.parse(init.body).messages[1].content; return answer('T'); };
  try { await analyze('http://127.0.0.1:1234/v1', 'm', conversation('c', ['a', 'b'])); } finally { global.fetch = realFetch; }
  assert.match(prompt, /specific, self-contained/); assert.match(prompt, /never "Go see the person mentioned"/);
  const texts = ['Go see the person mentioned', 'Do that thing.', 'Call him', 'Follow up on it', 'Ask the guy we talked about for the quote', 'Send Dana the stuff', 'Call Dana', 'Book hotel', 'Email Priya the signed lease by Friday', 'Pick up the kids at 3'];
  const out = clean({ title: 'T', summary: '', sections: [], actionItems: texts.map(text => ({ text })) }, 2);
  assert.deepEqual(out.actionItems.map(a => a.text), ['Send Dana the stuff', 'Call Dana', 'Book hotel', 'Email Priya the signed lease by Friday', 'Pick up the kids at 3'], 'naming who (Dana) is specific enough');
});

test('spoken due phrases resolve to a local date only when they name one day', () => {
  const wednesday = new Date(2026, 10, 25, 15, 30).getTime(), friday = new Date(2026, 10, 27, 9).getTime();
  const cases = [
    ['today', wednesday, '2026-11-25'], ['tonight', wednesday, '2026-11-25'], ['later today', wednesday, '2026-11-25'], ['by end of day', wednesday, '2026-11-25'], ['this afternoon', wednesday, '2026-11-25'],
    ['tomorrow', wednesday, '2026-11-26'], ['Tomorrow morning', wednesday, '2026-11-26'], ['the day after tomorrow', wednesday, '2026-11-27'], ['in 3 days', wednesday, '2026-11-28'], ['in two days', wednesday, '2026-11-27'],
    ['Friday', wednesday, '2026-11-27'], ['by Friday', wednesday, '2026-11-27'], ['this Friday', wednesday, '2026-11-27'], ['Wednesday', wednesday, '2026-11-25'], ['Monday', wednesday, '2026-11-30'],
    ['Friday', friday, '2026-11-27'], ['next Friday', wednesday, '2026-12-04'], ['next Friday', friday, '2026-12-04'], ['tomorrow, Thursday', wednesday, '2026-11-26'],
    ['December 8', wednesday, '2026-12-08'], ['Dec. 8th', wednesday, '2026-12-08'], ['8 December', wednesday, '2026-12-08'], ['November 25', wednesday, '2026-11-25'], ['November 1', wednesday, '2027-11-01'], ['January 5, 2027', wednesday, '2027-01-05'],
    ['Dec 31', new Date(2026, 11, 31, 23, 30).getTime(), '2026-12-31'], ['tomorrow', new Date(2026, 11, 31, 20).getTime(), '2027-01-01'],
  ];
  for (const [phrase, at, expected] of cases) assert.equal(resolveDue(phrase, at), expected, phrase);
  for (const phrase of ['next week', 'this week', 'end of the week', 'this weekend', 'next month', 'soon', 'later', 'ASAP', 'Friday or Monday', 'after Friday', 'last Friday', 'at 3pm', 'February 30', 'tomorrow, Friday', 'every Monday', '', 'sometime'])
    assert.equal(resolveDue(phrase, wednesday), undefined, phrase);
  assert.equal(resolveDue('Friday', NaN), undefined); assert.equal(resolveDue(undefined, wednesday), undefined);
});

test('applied AI reminders gain a local due date and keep the spoken phrase', () => {
  const c = conversation('c1', ['we must book', 'the hotel'], { start: new Date(2026, 10, 25, 15).getTime() });
  const store = { c1: { title: 'T', summary: 'S', sections: [], actionItems: [{ text: 'Book the hotel', due: 'Friday' }, { text: 'Call Dana', due: 'next week' }, { text: 'Pay rent' }], hash: linesHash(c.lines), model: 'm', at: 'x' } };
  const [shown] = applyAi([c], store);
  assert.deepEqual(shown.actionItems, [{ text: 'Book the hotel', due: 'Friday', dueDate: '2026-11-27' }, { text: 'Call Dana', due: 'next week' }, { text: 'Pay rent' }]);
  assert.deepEqual(store.c1.actionItems[0], { text: 'Book the hotel', due: 'Friday' }, 'the stored result is not changed');
});

test('a server refusal whose reason mentions a dropped connection keeps the server\'s reason and still stops until Try again', async () => {
  const realFetch = global.fetch;
  let chats = 0;
  global.fetch = async () => { chats++; return refused(400, { error: { message: 'Generation was terminated: prompt exceeds context length' } }); };
  try {
    await assert.rejects(analyze('http://127.0.0.1:1234/v1', 'm', conversation('c', ['a', 'b'])), { message: 'The local AI server answered 400: Generation was terminated: prompt exceeds context length.' });
    global.fetch = async () => refused(400, { error: 'upstream fetch failed; socket hang up' });
    await assert.rejects(analyze('http://127.0.0.1:1234/v1', 'm', conversation('c', ['a', 'b'])), { message: 'The local AI server answered 400: upstream fetch failed; socket hang up.' });
    global.fetch = async () => { chats++; return refused(400, { error: { message: 'Generation was terminated: prompt exceeds context length' } }); };
    chats = 0;
    const library = { settings: { aiEnabled: true, aiModel: 'm' }, ai: {} };
    const { timers, setTimer, clearTimer } = fakeTimers();
    const queue = new AiQueue({ library: () => library, conversations: () => [conversation('a', ['a', 'x']), conversation('b', ['b', 'x'])], persist: () => {}, changed: () => {}, setTimer, clearTimer });
    queue.kick(); await queue.running;
    assert.match(queue.lastError, /^The local AI server answered 400: Generation was terminated/);
    assert.equal(timers.length, 0, 'not treated as an outage and retried by itself'); assert.equal(chats, 1);
    const network = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    global.fetch = async () => { throw network; };
    await assert.rejects(analyze('http://127.0.0.1:1234/v1', 'm', conversation('c', ['a', 'b'])), /No local AI server is running/, 'a real dropped connection is still an outage');
  } finally { global.fetch = realFetch; }
});

test('only action items that just point back at the conversation are dropped; specific ones that use pronouns or "stuff" are kept', () => {
  const keep = ['Buy whatever snacks Dana wants for the party', 'Return the stuff to Amazon', 'Email Dana about it', 'Send the report to her', 'Ask Priya whether this works for the client', 'Move the thing on the porch into the garage'];
  const drop = ['Do that thing', 'Handle the stuff', 'Go see him', 'Look into it', 'Follow up on it', 'Check whatever was mentioned', 'Talk to the person we discussed', 'Deal with this'];
  const out = clean({ title: 'T', summary: '', sections: [], actionItems: [...keep, ...drop].map(text => ({ text })) }, 2);
  assert.deepEqual(out.actionItems.map(a => a.text), keep);
});

test('a weekday given with a day number or a full date resolves to that date, or to none when they disagree', () => {
  const wednesday = new Date(2026, 10, 25, 15, 30).getTime();
  const cases = [['Friday the 4th', '2026-12-04'], ['by Friday the 4th', '2026-12-04'], ['Friday, December 4', '2026-12-04'], ['Friday December 4th', '2026-12-04'], ['next Friday, December 4', '2026-12-04'], ['the 4th', '2026-12-04'], ['by the 30th', '2026-11-30'], ['the 25th', '2026-11-25']];
  for (const [phrase, expected] of cases) assert.equal(resolveDue(phrase, wednesday), expected, phrase);
  for (const phrase of ['Thursday the 4th', 'Friday, December 5', 'not today', 'not tomorrow', 'before Friday', 'Monday the 31st'])
    assert.equal(resolveDue(phrase, wednesday), undefined, phrase);
});
