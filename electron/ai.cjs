'use strict';
// Local AI for pendant conversations: title, summary, topic sections and action
// items from an OpenAI-compatible server running on THIS computer (LM Studio,
// Ollama, llama.cpp). Remote hosts are refused; transcripts never leave the PC.
const crypto = require('node:crypto');

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const DEFAULT_ENDPOINT = 'http://127.0.0.1:1234/v1';
const MAX_TRANSCRIPT_CHARS = 9000; // fits a 4k-token context with room for the answer
const MAX_LINE_CHARS = 240;
const REQUEST_TIMEOUT_MS = 180000;
const CONNECTION_LOST = /ECONNREFUSED|ECONNRESET|ECONNABORTED|EPIPE|UND_ERR_SOCKET|UND_ERR_CLOSED|fetch failed|socket hang up|other side closed|terminated/i;

function localEndpoint(value) {
  let url;
  try { url = new URL(typeof value === 'string' && value.trim() ? value.trim() : DEFAULT_ENDPOINT); } catch { throw new Error('Enter a local server address such as http://127.0.0.1:1234/v1.'); }
  if (!['http:', 'https:'].includes(url.protocol) || !LOCAL_HOSTS.has(url.hostname) || url.username || url.password) throw new Error('Local AI must run on this computer (localhost or 127.0.0.1). Remote servers are not allowed.');
  return url.toString().replace(/\/+$/, '');
}

// The server's own reason for a refused request, read from an OpenAI-style
// {error:{message}} or {error:"..."} body. A model that failed to load (LM
// Studio's JIT load canceled, nothing loaded, unknown model id) gets an
// actionable message; MODEL_LOAD marks it as a transient whole-server problem.
const MODEL_LOAD_REASON = /fail(?:ed|s)? to load|could not load|error loading|\bmodels?\b.{0,160}?\bnot (?:loaded|found|available)|no models? (?:is |are )?loaded|model_not_found/i;
const MODEL_LOAD = /could not load .* Open LM Studio and load the model/;
async function refusal(response, model) {
  let reason = '';
  try {
    const raw = typeof response.text === 'function' ? await response.text() : '';
    let data = null; try { data = JSON.parse(raw); } catch { /* not JSON */ }
    const value = typeof data?.error === 'string' ? data.error : typeof data?.error?.message === 'string' ? data.error.message : typeof data?.message === 'string' ? data.message : '';
    reason = value.replace(/\s+/g, ' ').trim().slice(0, 300);
  } catch { /* no readable body */ }
  if (reason && MODEL_LOAD_REASON.test(reason)) return `LM Studio could not load ${typeof model === 'string' && model.trim() ? model.trim().slice(0, 120) : 'the model'}. Open LM Studio and load the model, or pick another model.`;
  return `The local AI server answered ${response.status}${reason ? `: ${reason.replace(/[.\s]+$/, '')}` : ''}.`;
}

async function request(endpoint, path, body, timeout = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(`${localEndpoint(endpoint)}${path}`, {
      method: body ? 'POST' : 'GET', signal: controller.signal, redirect: 'error',
      headers: body ? { 'content-type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) throw Object.assign(new Error(await refusal(response, body?.model)), { refused: true });
    return await response.json();
  } catch (error) {
    if (error.refused) throw error; // the server answered: its own reason is never read as a dropped connection
    if (error.name === 'AbortError') throw new Error('The local AI server did not answer in time.');
    // Refused, reset or dropped connections all mean the server is not there (code and message both checked).
    if (CONNECTION_LOST.test(`${error.cause?.code || ''} ${error.code || ''} ${error.message || ''} ${error.cause?.message || ''}`)) throw new Error('No local AI server is running at that address. Start LM Studio\'s server (or Ollama) and try again.');
    throw error;
  } finally { clearTimeout(timer); }
}

async function listModels(endpoint) {
  const data = await request(endpoint, '/models', null, 10000);
  return (Array.isArray(data?.data) ? data.data : []).map(m => m?.id).filter(id => typeof id === 'string' && !/embed|whisper/i.test(id)).slice(0, 200);
}

const linesHash = lines => crypto.createHash('sha256').update(lines.map(l => l.text).join('\n')).digest('hex').slice(0, 32);

// Long conversations are sampled evenly; line numbers stay the original ones.
function promptLines(lines) {
  const numbered = lines.map((line, i) => `[${i}] ${line.text.replace(/\s+/g, ' ').trim().slice(0, MAX_LINE_CHARS)}`);
  let total = numbered.reduce((n, l) => n + l.length + 1, 0);
  if (total <= MAX_TRANSCRIPT_CHARS) return { text: numbered.join('\n'), sampled: false };
  const step = Math.ceil(total / MAX_TRANSCRIPT_CHARS);
  return { text: numbered.filter((_, i) => i % step === 0).join('\n'), sampled: true };
}

const SCHEMA = { type: 'object', additionalProperties: false, required: ['title', 'summary', 'sections', 'actionItems'], properties: {
  title: { type: 'string' }, summary: { type: 'string' },
  sections: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['title', 'startLine'], properties: { title: { type: 'string' }, startLine: { type: 'integer' } } } },
  actionItems: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['text'], properties: { text: { type: 'string' }, due: { type: 'string' } } } },
} };

function parseAnswer(message) {
  for (const raw of [message?.content, message?.reasoning_content, message?.reasoning]) {
    if (typeof raw !== 'string') continue;
    const start = raw.indexOf('{'), end = raw.lastIndexOf('}');
    if (start < 0 || end <= start) continue;
    try { return JSON.parse(raw.slice(start, end + 1)); } catch { /* try the next field */ }
  }
  throw new Error('The local AI answer was not valid JSON.');
}

function clean(answer, lineCount) {
  const text = (v, max) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().replace(/^["'“]+|["'”]+$/g, '').slice(0, max) : '');
  const title = text(answer?.title, 120);
  if (!title) throw new Error('The local AI answer had no title.');
  const seen = new Set();
  const sections = (Array.isArray(answer.sections) ? answer.sections : [])
    .map(s => ({ title: text(s?.title, 120), startLine: Number.isInteger(s?.startLine) && s.startLine >= 0 ? Math.min(s.startLine, lineCount - 1) : -1 }))
    .filter(s => s.title && s.startLine >= 0 && !seen.has(s.startLine) && seen.add(s.startLine))
    .sort((a, b) => a.startLine - b.startLine).slice(0, 40);
  if (sections.length && sections[0].startLine !== 0) sections[0].startLine = 0;
  const actionItems = (Array.isArray(answer.actionItems) ? answer.actionItems : [])
    .map(a => { const item = { text: text(a?.text, 400) }; const due = text(a?.due, 80); if (due) item.due = due; return item; }).filter(a => a.text && !vagueAction(a.text)).slice(0, 20);
  return { title, summary: text(answer.summary, 1200), sections, actionItems };
}

// An action item that only points back into the conversation ("Go see the
// person mentioned", "Do that thing", "Call him") cannot be acted on later.
const VAGUE_REFERENCE = /\b(?:the|that|this|those|these)\s+(?:person|people|guy|gal|man|woman|lady|thing|things|stuff|place|item|items|issue|topic|matter|one|ones|details?|info|information)\s+(?:(?:that|which|who|we|you|they|he|she|i)\s+)?(?:was\s+|were\s+|got\s+)?(?:mentioned|discussed|referenced|talked about|brought up|from earlier|from before|in question)\b|\bwhatever\s+(?:(?:was|were|we|you|they|he|she|i)\s+)+(?:mentioned|discussed|said|talked about|brought up)\b/i;
// A verb (and its particles) whose only object is a pronoun or "that thing": "Call him",
// "Follow up on it", "Go see him", "Do that thing". Items that name who or what stay,
// pronoun or not ("Email Dana about it", "Return the stuff to Amazon").
const VAGUE_OBJECT = /^(?:go\s+|come\s+)?\S+(?:\s+(?:up|with|to|on|about|back|over|in|into|out|at|for|after|of))*\s+(?:him|her|them|it|that|this|there|those|these|one|(?:that|this|the)\s+(?:thing|things|stuff))$/i;
function vagueAction(value) { const t = value.replace(/[.!?]+$/, '').trim(); return VAGUE_REFERENCE.test(t) || VAGUE_OBJECT.test(t); }

// Resolves a spoken due phrase to a local calendar date (YYYY-MM-DD) against the
// local day the conversation started, only when the phrase names one day:
// - "today", "tonight", "this morning/afternoon/evening", "end of day" = that day;
//   "tomorrow" = +1; "day after tomorrow" = +2; "in N days" = +N.
// - A weekday ("Friday", "by Friday", "this Friday") is its next occurrence on or
//   after the conversation day, so "Friday" said on a Friday is that day.
// - "next Friday" is one week after that upcoming Friday (common US usage:
//   said on Wednesday Nov 25, "Friday" is Nov 27 and "next Friday" is Dec 4).
// - A month and day ("December 8", "Dec 8th", "8 December") is that date in the
//   conversation's year, or next year when it is already past; an explicit year is kept.
// - A bare day number ("the 4th", "by the 30th") is the next such date on or after
//   the conversation day.
// - Beside a date ("Friday the 4th", "Friday, December 4") a weekday only has to
//   agree with it; when it does not ("Thursday the 4th") nothing is resolved.
// - Anything vaguer, negated or ambiguous ("next week", "this weekend", "soon",
//   "Friday or Monday", "after Friday", "before Friday", "not today", a bare clock
//   time) stays unresolved.
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MONTH_NAME = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const COUNTS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const UNRESOLVED_DUE = /\b(?:or|after|last|past|ago|following|every|each|weekly|daily|between|week|weeks|weekend|month|months|year|years|soon|sometime|eventually|asap|later|before|not|no|never|unless|except)\b/;
const isoDay = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
function resolveDue(phrase, start) {
  if (typeof phrase !== 'string' || !Number.isFinite(start)) return undefined;
  let p = phrase.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  if (!p) return undefined;
  p = p.replace(/\blater (?:today|tonight)\b/g, 'today').replace(/\bend of (?:the )?day\b|\beod\b/g, 'today').replace(/\b(?:the )?day after tomorrow\b/g, 'overmorrow');
  if (UNRESOLVED_DUE.test(p)) return undefined;
  const at = new Date(start), year = at.getFullYear(), month = at.getMonth(), date = at.getDate();
  const day = offset => new Date(year, month, date + offset);
  const found = [];
  if (/\bovermorrow\b/.test(p)) found.push(day(2));
  if (/\btomorrow\b/.test(p)) found.push(day(1));
  if (/\b(?:today|tonight|this (?:morning|afternoon|evening))\b/.test(p)) found.push(day(0));
  for (const m of p.matchAll(/\bin (\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten) days?\b/g)) found.push(day(COUNTS[m[1]] || Number(m[1])));
  const dated = [];
  const explicit = (name, d, y) => {
    const index = MONTHS.findIndex(full => full.startsWith(name.slice(0, 3))), n = Number(d);
    let candidate = new Date(y ? Number(y) : year, index, n);
    if (candidate.getMonth() !== index || candidate.getDate() !== n) return dated.push(null);
    if (!y && candidate < day(0)) candidate = new Date(year + 1, index, n);
    if (candidate.getMonth() !== index) return dated.push(null); // Feb 29 of a year without one
    dated.push(candidate);
  };
  const monthFirst = new RegExp(`\\b${MONTH_NAME} (\\d{1,2})(?:st|nd|rd|th)?(?: (20\\d\\d))?\\b`, 'g'), dayFirst = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)? (?:of )?${MONTH_NAME}(?: (20\\d\\d))?\\b`, 'g');
  for (const m of p.matchAll(monthFirst)) explicit(m[1], m[2], m[3]);
  for (const m of p.matchAll(dayFirst)) explicit(m[2], m[1], m[3]);
  // A bare day number: the first month from this one that has that day, on or after the conversation day.
  for (const m of p.replace(monthFirst, ' ').replace(dayFirst, ' ').matchAll(/\bthe (\d{1,2})(?:st|nd|rd|th)\b/g)) {
    const n = Number(m[1]); let hit = null;
    for (let k = 0; k <= 12 && !hit && n >= 1 && n <= 31; k++) { const candidate = new Date(year, month + k, n); if (candidate.getDate() === n && candidate >= day(0)) hit = candidate; }
    dated.push(hit);
  }
  found.push(...dated);
  for (const m of p.matchAll(/\b(next |this |coming )?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/g)) {
    const weekday = WEEKDAYS.indexOf(m[2]);
    // Beside a date the weekday is a check on it, not a second date.
    if (dated.length) { if (dated.some(d => d && d.getDay() !== weekday)) found.push(null); continue; }
    const ahead = (weekday - at.getDay() + 7) % 7;
    found.push(day(ahead + (m[1] === 'next ' ? 7 : 0)));
  }
  const days = new Set(found.map(d => (d ? isoDay(d) : '')));
  return days.size === 1 && !days.has('') ? [...days][0] : undefined;
}

async function analyze(endpoint, model, conversation) {
  const lines = conversation.lines;
  const { text, sampled } = promptLines(lines);
  const when = new Date(conversation.start).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });
  const body = {
    model, temperature: 0.2, max_tokens: 900, stream: false,
    messages: [
      { role: 'system', content: 'You title and summarize transcripts recorded by a wearable microphone. Transcripts may contain speech-recognition mistakes; infer the meaning. Reply with JSON only. /no_think' },
      { role: 'user', content: `Conversation recorded ${when}. Transcript lines are numbered${sampled ? ' (long transcript: evenly sampled lines)' : ''}.\n${text}\n\nReturn JSON with:\n- title: a descriptive phrase of about 7 words, like a meeting title (no quotes, no trailing period)\n- summary: 1-2 plain sentences\n- sections: where the topic changes; startLine is the first line number of each topic; the first starts at 0; use 1 section for a single topic\n- actionItems: specific, self-contained tasks someone committed to or was asked to do. Each must make sense on its own, naming who or what concretely (like "Email Dana the signed lease", never "Go see the person mentioned" or "Do that thing"); leave out any task you cannot state that specifically; empty if none\n- due: only if a time is stated, the time phrase as said (like "tomorrow", "Friday", "December 8")` },
    ],
    response_format: { type: 'json_schema', json_schema: { name: 'conversation', strict: true, schema: SCHEMA } },
  };
  const data = await request(endpoint, '/chat/completions', body);
  return clean(parseAnswer(data?.choices?.[0]?.message), lines.length);
}

// One conversation at a time, newest first; results keyed by conversation id
// and the transcript hash, so edits or new transcript lines refresh them.
// Server problems (not running, too slow, 5xx) pause the whole queue with a
// growing delay instead of spending any conversation's retry budget.
// Whole-server outages pause the queue; a timeout is charged to that conversation
// (a transcript too long for a slow model must not block every other one).
// Two different conversations timing out in a row (or a timeout plus an
// unanswered GET /models) is a hung server: pause and charge nobody. A
// conversation whose prompt keeps crashing the model (5xx while /models still
// answers) is skipped after SERVER_ERROR_LIMIT tries so it cannot block the rest.
// A model that failed to load is waited out like an outage; any other refused
// request (4xx) stops the queue until the next kick.
const SERVER_DOWN = /No local AI server|answered 5\d\d/;
const TIMED_OUT = /did not answer in time/;
const MAX_TRIES = 2, SERVER_ERROR_LIMIT = 3, PROBE_TIMEOUT_MS = 10000, SLOW_STREAK = 3;
const BACKOFF_MS = [15000, 30000, 60000, 120000, 300000];
class AiQueue {
  constructor({ library, conversations, persist, changed, setTimer = setTimeout, clearTimer = clearTimeout }) {
    Object.assign(this, { library, conversations, persist, changed, setTimer, clearTimer });
    this.running = null; this.lastError = ''; this.failed = new Map(); this.stopped = false; this.timer = null; this.outages = 0; this.retryAt = null;
    this.timedOut = new Map(); this.serverErrors = { id: null, n: 0 }; this.stuck = false; this.timeoutCharged = new Set();
  }
  settings() { const s = this.library().settings; return { enabled: s.aiEnabled === true, endpoint: s.aiEndpoint || DEFAULT_ENDPOINT, model: s.aiModel || '' }; }
  store() { const lib = this.library(); if (!lib.ai || typeof lib.ai !== 'object') lib.ai = {}; return lib.ai; }
  pending() {
    const store = this.store();
    return this.conversations().filter(c => !c.imported && c.transcribed && c.lines.length >= 2 && store[c.id]?.hash !== linesHash(c.lines) && (this.failed.get(c.id) || 0) < MAX_TRIES);
  }
  snapshot() { const s = this.settings(); return { enabled: s.enabled, endpoint: s.endpoint, model: s.model, running: !!this.running, queued: s.enabled && s.model ? this.pending().length : 0, lastError: this.lastError, retryAt: this.retryAt }; }
  kick() { if (!this.running && !this.stopped && !this.timer) this.running = this.next().finally(() => { this.running = null; this.changed(); }); }
  pause() {
    const delay = BACKOFF_MS[Math.min(this.outages, BACKOFF_MS.length - 1)];
    this.outages++; this.retryAt = Date.now() + delay;
    this.timer = this.setTimer(() => { this.timer = null; this.retryAt = null; this.kick(); }, delay);
    this.timer?.unref?.();
  }
  cancelPause() { if (this.timer) this.clearTimer(this.timer); this.timer = null; this.retryAt = null; }
  stop() { this.stopped = true; this.cancelPause(); }
  async alive(endpoint) { try { await request(endpoint, '/models', null, PROBE_TIMEOUT_MS); return true; } catch { return false; } }
  charge(id, n = 1) { this.failed.set(id, (this.failed.get(id) || 0) + n); }
  // A hung server: give back the retries its timeouts cost and wait with backoff.
  outage() {
    for (const [id, n] of this.timedOut) { const left = (this.failed.get(id) || 0) - n; if (left > 0) this.failed.set(id, left); else this.failed.delete(id); this.timedOut.set(id, 0); }
    if (!this.stopped) this.pause();
  }
  healthy() {
    // Recovering from a stuck model gives back what its timeouts cost.
    if (this.stuck) for (const id of this.timeoutCharged) this.failed.delete(id);
    this.stuck = false; this.timeoutCharged.clear(); this.outages = 0; this.timedOut.clear(); this.serverErrors = { id: null, n: 0 };
  }
  async next() {
    for (;;) {
      const s = this.settings();
      if (!s.enabled || !s.model || this.stopped) return;
      const c = this.pending()[0];
      if (!c) return;
      this.changed();
      const hash = linesHash(c.lines);
      try {
        const result = await analyze(s.endpoint, s.model, c);
        this.healthy();
        // The recording may have been deleted (or regrouped) while the model ran.
        if (this.stopped || !this.conversations().some(x => x.id === c.id)) continue;
        this.store()[c.id] = { ...result, hash, model: s.model, at: new Date().toISOString() };
        this.lastError = ''; this.failed.delete(c.id);
        this.persist();
      } catch (error) {
        this.lastError = error.message || 'Local AI failed.';
        if (this.stopped) return;
        if (TIMED_OUT.test(this.lastError)) {
          // Server not answering at all: an outage. Refund what timeouts cost, wait.
          if (!(await this.alive(s.endpoint))) { if (!this.timedOut.has(c.id)) this.timedOut.set(c.id, 0); this.outage(); return; }
          // Already known to be stuck: wait longer, charge nothing more.
          if (this.stuck) { if (!this.stopped) this.pause(); return; }
          // Server answers but this transcript is too slow: charge it so it is
          // skipped after MAX_TRIES and the rest proceed (no starvation).
          this.timedOut.set(c.id, (this.timedOut.get(c.id) || 0) + 1); this.charge(c.id); this.timeoutCharged.add(c.id);
          // Several different transcripts in a row timing out means a stuck model:
          // wait with backoff instead of hammering it; the first success refunds.
          if (this.timedOut.size >= SLOW_STREAK) { this.stuck = true; this.timedOut.clear(); if (!this.stopped) this.pause(); return; }
          continue;
        }
        if (SERVER_DOWN.test(this.lastError)) { // whole server: wait, then resume by itself
          if (/answered 5/.test(this.lastError)) {
            const n = this.serverErrors.id === c.id ? this.serverErrors.n + 1 : 1;
            this.serverErrors = { id: c.id, n };
            if (n >= SERVER_ERROR_LIMIT && await this.alive(s.endpoint)) { this.serverErrors = { id: null, n: 0 }; this.charge(c.id, MAX_TRIES); continue; } // this prompt crashes the model: skip it
          }
          if (!this.stopped) this.pause(); return;
        }
        // The model could not be loaded (another client busy with the engine, model
        // unloaded or renamed): no conversation's fault, so charge nobody and retry
        // by itself with the same growing, capped delay as an outage.
        if (MODEL_LOAD.test(this.lastError)) { if (!this.stopped) this.pause(); return; }
        this.charge(c.id);
        if (/answered 4/.test(this.lastError)) return; // request refused: stop until the next kick
      }
    }
  }
  retry() { this.cancelPause(); this.healthy(); this.failed.clear(); this.lastError = ''; this.kick(); }
}

// Reminder ids survive regrouping and transcript edits: they depend only on
// the conversation's first recording and the action text.
function aiReminderId(sessionId, text) {
  return `ai_${crypto.createHash('sha256').update(`${sessionId}
${String(text).replace(/\s+/g, ' ').trim().toLowerCase()}`).digest('hex').slice(0, 20)}`;
}

// A title the person gave (an imported file's name or an edited title) is kept;
// the AI summary, sections and action items are still shown.
function keepsTitle(c, byId) {
  const members = [...new Set((c.spans || []).map(span => span.sessionId))].map(sid => byId.get(sid)).filter(Boolean);
  if (members.some(s => s.titleEdited === true)) return true;
  return members.length === 1 && members[0].source === 'import' && typeof members[0].title === 'string' && !!members[0].title.trim();
}

// Applies stored AI results to built conversations for display.
function applyAi(conversations, store, sessions = []) {
  const byId = new Map((sessions || []).map(s => [s.id, s]));
  for (const c of conversations) {
    const r = store?.[c.id];
    if (!r || c.imported || r.hash !== linesHash(c.lines)) continue;
    if (!keepsTitle(c, byId)) c.title = r.title;
    // dueDate is derived for display (the spoken phrase stays in due), never stored.
    c.summary = r.summary; c.actionItems = (r.actionItems || []).map(a => { const dueDate = a.due ? resolveDue(a.due, c.start) : undefined; return dueDate ? { ...a, dueDate } : a; }); c.ai = { model: r.model, at: r.at };
    for (const section of r.sections || []) if (c.lines[section.startLine]) c.lines[section.startLine] = { ...c.lines[section.startLine], section: section.title };
  }
  return conversations;
}

module.exports = { localEndpoint, listModels, analyze, AiQueue, applyAi, aiReminderId, keepsTitle, linesHash, promptLines, parseAnswer, clean, resolveDue, vagueAction, DEFAULT_ENDPOINT };
