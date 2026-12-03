'use strict';
// Ask: questions about your own conversations, answered by the local AI server
// (LM Studio / Ollama on THIS computer) from excerpts the search index finds.
// Retrieval-augmented: every question runs a search (plus the days a date phrase
// names), the best lines are numbered [1]..[n], and the model must answer only
// from them and cite the numbers. Citations map back to the conversation and the
// exact moment, so the window can open Lifelog there.
//
// Retrieval is hybrid when meaning search (semantic.cjs) is built: keyword (BM25)
// and embedding hits are merged by reciprocal rank fusion, so a question about
// "scripture" also finds a Psalm 23 conversation that never says the word. Without
// an embedding model the chat model suggests related words (query expansion).
// "Last/latest/most recent" questions read the newest relevant conversations,
// newest first; "how many times / list every" questions read more of them.
//
// Pure functions plus a few local requests; nothing is written to disk here.
const { localEndpoint } = require('./ai.cjs');
const { words } = require('./search.cjs');
const { rrf, relevantSemantic } = require('./semantic.cjs');

const DEFAULT_BUDGET_TOKENS = 6000;   // excerpts; the rest of the window is the chat and the answer
const CHARS_PER_TOKEN = 3.5;
const MAX_CONVERSATIONS = 8, WINDOW = 4, MAX_LINES_PER_CONVERSATION = 40, MAX_LINE_CHARS = 400;
const HISTORY_TURNS = 6, MAX_ANSWER_TOKENS = 1200, THINK_ANSWER_TOKENS = 8000, REQUEST_TIMEOUT_MS = 300000;
const MAX_RECENT = 6, RECENT_POOL = 24, MAX_LISTED = 20, LIST_WINDOW = 2, LIST_LINES = 14, EXPAND_TIMEOUT_MS = 8000;
// "the last conversation about...", "most recent", "lately" - but not "last week" / "last Tuesday" (dates).
const RECENCY = /\b(last|latest|most recent(?:ly)?|recent|recently|newest|lately)\b/;
const LISTING = /\b(how many|how often|list (?:all|every|each)|every time|all the times|each time|count)\b/;
const STOP = new Set(('a an and are as at be but by can could did do does for from had has have how i if in into is it its me my of on or our so than that the their them then there these they this to us was we were what when where which who whom why will with would you your about tell said say says talk talked talking discuss discussed mention mentioned anything something everything any some all please remind recall remember know whether ever again also just am im ive id ill been being he she him her his hers not no yes okay ok supposed going gonna need needs want wants should shall may might must more else other one ones thing things stuff way get got latest recent recently newest lately conversation conversations regarding time times many often list count happen happens happened happening').split(' '));
// Words that make a question lean on the one before ("what else did she say?").
const SHORT_CONVERSATION = 24;
const ANAPHORA = /\b(it|that|this|those|these|he|she|him|her|they|them|there|then|else|more|again|also|and|same)\b/i;
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
// A month's name or short form, never a word that merely starts like one (Maya, marketing,
// decision, novel: all were dropped from searches until the Ask eval, 2026-12-02).
const MONTH = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const MONTH_WORD = new RegExp(`^${MONTH}$`);
const MONTH_DAY = new RegExp(String.raw`\b${MONTH}\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b(?:,?\s*(\d{4}))?`);
const DAY_MONTH = new RegExp(String.raw`\b(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?${MONTH}\b(?:,?\s*(\d{4}))?`);

const pad = n => String(n).padStart(2, '0');
const isoDay = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
function startOfDay(d) { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; }
function addDays(d, n) { const x = new Date(d); x.setDate(x.getDate() + n); return x; }
function range(from, toExclusive) { const days = []; for (let d = startOfDay(from); d < toExclusive && days.length < 31; d = addDays(d, 1)) days.push(isoDay(d)); return days; }

// The days a question is about, in the user's local time zone, or null.
// "today", "yesterday", "this week", "last week", "this month", "last Tuesday",
// "on Friday", "Nov 20", "November 20th", "20 November", "2026-11-20", "3 days ago".
function dateIntent(question, now = new Date()) {
  const q = String(question || '').toLowerCase();
  const today = startOfDay(now);
  const span = (from, toExclusive, label) => ({ from: from.getTime(), to: toExclusive.getTime() - 1, days: range(from, toExclusive), label });
  let m;
  if ((m = q.match(/\b(\d{4})-(\d{2})-(\d{2})\b/))) { const d = new Date(+m[1], +m[2] - 1, +m[3]); if (!isNaN(d)) return span(d, addDays(d, 1), isoDay(d)); }
  // Part of today: morning until noon, afternoon until five, evening after (Ask eval 2026-12-02:
  // "what happened this morning?" used to read the whole day).
  if (/\bthis morning\b/.test(q)) return span(today, new Date(today.getFullYear(), today.getMonth(), today.getDate(), 12), 'this morning');
  if (/\bthis afternoon\b/.test(q)) return { ...span(today, addDays(today, 1), 'this afternoon'), from: new Date(today.getFullYear(), today.getMonth(), today.getDate(), 12).getTime(), to: new Date(today.getFullYear(), today.getMonth(), today.getDate(), 17).getTime() - 1 };
  if (/\b(this evening|tonight)\b/.test(q)) return { ...span(today, addDays(today, 1), 'this evening'), from: new Date(today.getFullYear(), today.getMonth(), today.getDate(), 17).getTime() };
  if (/\btoday\b/.test(q)) return span(today, addDays(today, 1), 'today');
  if (/\byesterday\b/.test(q)) return span(addDays(today, -1), today, 'yesterday');
  if ((m = q.match(/\b(\d{1,2}|two|three|four|five|six|seven)\s+days?\s+ago\b/))) {
    const n = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7 }[m[1]] || Number(m[1]);
    const d = addDays(today, -n); return span(d, addDays(d, 1), `${n} days ago`);
  }
  const monday = addDays(today, -((today.getDay() + 6) % 7));
  if (/\bthis week\b/.test(q)) return span(monday, addDays(today, 1), 'this week');
  if (/\blast week\b/.test(q)) return span(addDays(monday, -7), monday, 'last week');
  if (/\bthis month\b/.test(q)) return span(new Date(today.getFullYear(), today.getMonth(), 1), addDays(today, 1), 'this month');
  if ((m = q.match(/\b(last|on|this past|past)?\s*(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/))) {
    const want = WEEKDAYS.indexOf(m[2]);
    let back = (today.getDay() - want + 7) % 7;
    if (back === 0 && m[1] === 'last') back = 7; // "last Friday" on a Friday means a week ago
    const d = addDays(today, -back); return span(d, addDays(d, 1), m[2][0].toUpperCase() + m[2].slice(1));
  }
  const monthDay = q.match(MONTH_DAY) || (() => { const x = q.match(DAY_MONTH); return x ? [x[0], x[2], x[1], x[3]] : null; })();
  if (monthDay) {
    const month = MONTHS.indexOf(monthDay[1].slice(0, 3)), day = Number(monthDay[2]);
    let year = monthDay[3] ? Number(monthDay[3]) : today.getFullYear();
    let d = new Date(year, month, day);
    if (!monthDay[3] && d > today) d = new Date(year - 1, month, day); // "Dec 20" in November means last December
    if (d.getMonth() === month) return span(d, addDays(d, 1), isoDay(d));
  }
  return null;
}

// Search words of a question: content words only, so "what did Dana say about the lease" searches "dana lease".
// A month is a search word unless it is part of a date ("Nov 20"): "the trip in March" searches "trip march".
function queryWords(question) {
  const out = [];
  const q = String(question || '').toLowerCase(), dated = MONTH_DAY.test(q) || DAY_MONTH.test(q);
  for (const w of words(question)) if (!STOP.has(w) && w.length > 1 && !/^\d{1,2}$/.test(w) && !WEEKDAYS.includes(w) && !(dated && (MONTH_WORD.test(w) || /^(\d{1,2}(st|nd|rd|th)|\d{4})$/.test(w))) && !['today', 'yesterday', 'week', 'month', 'ago', 'last', 'morning', 'afternoon', 'evening', 'tonight', 'days', 'day'].includes(w) && !out.includes(w)) out.push(w);
  return out.slice(0, 12);
}

// Removes reasoning blocks of thinking models (also an unterminated one while streaming).
function stripThink(text) {
  let t = String(text || '').replace(/<think>[\s\S]*?<\/think>/gi, '');
  const open = t.search(/<think>/i);
  if (open >= 0) t = t.slice(0, open);
  return t.replace(/^\s+/, '');
}

// Limitless numbers other speakers from 0; Lifelog shows them as Speaker 1, 2…
const speakerLabel = s => (!s ? '' : /^\d+$/.test(String(s)) ? `Speaker ${Number(s) + 1}` : String(s));
const clock = ms => new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
const dateLabel = ms => new Date(ms).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });

// What kind of answer the question wants, beyond its days.
function questionIntent(question, date = null) {
  const q = String(question || '').toLowerCase();
  return { recency: !date && RECENCY.test(q) && !/\blast\s+(night|year|month|week)\b/.test(q), listing: LISTING.test(q) };
}

// Picks the lines to show the model: around each matched line, plus every line
// containing a query word, within a character budget. Returns numbered excerpts.
// semantic: meaning hits [{id, score, line, end, start}] best first (semantic.cjs);
// expansion: related words from the chat model, used when there is no meaning search.
// Keyword, expansion and meaning rankings are merged by reciprocal rank fusion.
function retrieve(index, question, { now = new Date(), budgetTokens = DEFAULT_BUDGET_TOKENS, previousQuestions = [], semantic = [], expansion = [] } = {}) {
  const qw = queryWords(question);
  // A follow-up such as "what else did she say?" has few words of its own: it borrows the
  // last question's words and days. "What about the Tesla?" stands on its own.
  const previous = previousQuestions[previousQuestions.length - 1] || '';
  const followUp = !!previous && (qw.length === 0 || (qw.length < 2 && ANAPHORA.test(question)));
  const intent = dateIntent(question, now) || (followUp ? dateIntent(previous, now) : null);
  const { recency, listing } = questionIntent(question, intent);
  const searchWords = followUp ? [...qw, ...queryWords(previous)].slice(0, 12) : qw;
  const budget = Math.max(1500, Math.round(budgetTokens * CHARS_PER_TOKEN));
  const maxConversations = listing ? MAX_LISTED : recency ? MAX_RECENT : MAX_CONVERSATIONS;
  const pool = recency || listing ? 40 : 30;
  const picked = new Map(); // conversation id -> {conv, score, hits:Set(line)}
  const add = (id, line, score = 0) => {
    if (!id) return null;
    let entry = picked.get(id);
    if (!entry) { const conv = index.getConversation(id); if (!conv || !conv.lines?.length && !conv.summary) return null; entry = { conv, score: 0, hits: new Set() }; picked.set(id, entry); }
    entry.score = Math.max(entry.score, score);
    if (Number.isInteger(line) && line >= 0) entry.hits.add(line);
    return entry;
  };
  const lists = [], strong = new Set(), hitLines = new Map();
  const note = (id, line) => { if (!hitLines.has(id)) hitLines.set(id, []); hitLines.get(id).push(line); };
  let searched = 0;
  const filters = intent ? { from: intent.from, to: intent.to } : {};
  if (searchWords.length) {
    let found = index.search(searchWords.join(' '), { filters, limit: pool });
    // Nothing on those days with those words: fall back to the whole history.
    if (!found.results.length && intent && !semantic.length) found = index.search(searchWords.join(' '), { limit: 20 });
    searched = found.total;
    lists.push({ items: found.results.map(r => r.id) });
    for (const r of found.results) { note(r.id, r.line); if (r.matched >= r.of) strong.add(r.id); }
  }
  const extra = expansion.filter(w => !searchWords.includes(w));
  if (extra.length) {
    const found = index.search(extra.join(' '), { filters, limit: pool });
    searched = Math.max(searched, found.total);
    lists.push({ items: found.results.map(r => r.id), weight: 0.8 });
    found.results.forEach((r, i) => { note(r.id, r.line); if (i < 5 || (i < 10 && r.matched >= Math.min(2, r.of))) strong.add(r.id); });
  }
  if (semantic.length) {
    const inRange = semantic.filter(h => !intent || ((h.end ?? h.start) >= intent.from && h.start <= intent.to));
    const good = relevantSemantic(inRange);
    lists.push({ items: good.map(h => h.id) });
    for (const h of good) {
      strong.add(h.id);
      for (let l = h.line; l <= Math.max(h.line, h.end ?? h.line); l += WINDOW * 2 + 1) note(h.id, l);
      if (h.end > h.line) note(h.id, h.end);
    }
    searched = Math.max(searched, good.length);
  }
  const fused = [...rrf(lists).entries()].sort((a, b) => b[1] - a[1]);
  // Most recent: the newest of the relevant candidates, not the best-scoring one.
  let order = fused;
  if (recency && fused.length) {
    const top = fused.slice(0, RECENT_POOL), relevant = top.filter(([id]) => strong.has(id));
    order = relevant.length ? relevant : top.slice(0, MAX_RECENT);
  }
  for (const [id, score] of order) { const e = add(id, -1, score); if (e) for (const l of hitLines.get(id) || []) e.hits.add(l); }
  // The days themselves are read when the question has no searchable words ("what happened yesterday?")
  // or nothing matched on those days; a targeted question keeps only its matches.
  if (intent && (!searchWords.length || !picked.size)) {
    for (const day of intent.days) for (const conv of index.getDay(day)) { if (conv.start > intent.to || (conv.end ?? conv.start) < intent.from) continue; if (picked.size >= maxConversations * 2) break; add(conv.id, -1, 0.0001); }
  }
  const terms = new Set(searchWords);
  const newest = recency && picked.size > 0;
  const chosen = newest
    ? [...picked.values()].sort((a, b) => b.conv.start - a.conv.start).slice(0, maxConversations)
    : [...picked.values()].sort((a, b) => b.score - a.score || b.conv.start - a.conv.start).slice(0, maxConversations).sort((a, b) => a.conv.start - b.conv.start);
  const window = listing ? LIST_WINDOW : WINDOW, maxLines = listing ? LIST_LINES : MAX_LINES_PER_CONVERSATION;
  const excerpts = [];
  let used = 0;
  for (const { conv, hits } of chosen) {
    const lines = conv.lines || [];
    const keep = new Set();
    // A short conversation is read whole: the answer is often a line or two past the match.
    if (lines.length <= (listing ? 8 : SHORT_CONVERSATION)) lines.forEach((_, i) => keep.add(i));
    for (const h of hits) for (let i = Math.max(0, h - window); i <= Math.min(lines.length - 1, h + window); i++) keep.add(i);
    lines.forEach((l, i) => { if (words(l.text).some(w => terms.has(w))) keep.add(i); });
    // A whole-day question with no matching words: the start of each conversation (and its summary).
    if (!keep.size) for (let i = 0; i < Math.min(lines.length, 12); i++) keep.add(i);
    const ordered = [...keep].sort((a, b) => a - b).slice(0, maxLines);
    if (!ordered.length && !conv.summary) continue;
    const header = `${conv.title || 'Untitled conversation'} — ${dateLabel(conv.start)}`;
    const summary = conv.summary ? `Summary: ${conv.summary}` : '';
    let block = [], cost = header.length + summary.length + 20;
    for (const i of ordered) {
      const l = lines[i], text = String(l.text || '').replace(/\s+/g, ' ').trim().slice(0, MAX_LINE_CHARS);
      if (!text) continue;
      const n = excerpts.length + block.length + 1, speaker = speakerLabel(l.speaker);
      const row = `[${n}] ${clock(l.at)}${speaker ? ` ${speaker}:` : ''} ${text}`;
      if (used + cost + row.length > budget) break;
      block.push({ n, row, line: i, at: l.at, text, speaker: speaker || null, sessionId: l.sessionId, offset: l.offset });
      cost += row.length + 1;
    }
    if (!block.length && !summary) continue;
    used += cost;
    for (const b of block) excerpts.push({ ...b, conversationId: conv.id, kind: conv.kind, title: conv.title || 'Untitled conversation', day: conv.day, header, summary });
    if (!block.length) excerpts.push({ n: excerpts.length + 1, row: `[${excerpts.length + 1}] ${summary}`, line: -2, at: conv.start, text: conv.summary, speaker: null, conversationId: conv.id, kind: conv.kind, title: conv.title || 'Untitled conversation', day: conv.day, header, summary: '' });
    if (used >= budget) break;
  }
  // Group the numbered rows under their conversation headers for the prompt.
  const sections = [];
  let current = null;
  for (const e of excerpts) {
    if (!current || current.id !== e.conversationId) { current = { id: e.conversationId, lines: [`### ${e.header}${e.kind === 'limitless' ? ' (imported from Limitless)' : ''}`] }; if (e.summary) current.lines.push(e.summary); sections.push(current); }
    current.lines.push(e.row);
  }
  return { intent, recency: newest, listing, mode: semantic.length ? 'hybrid' : extra.length ? 'expanded' : 'keyword', expansion: extra, words: searchWords, searched, conversations: sections.length, excerpts, context: sections.map(s => s.lines.join('\n')).join('\n\n') };
}

// Ask about ONE capture (opened from its card): read that conversation itself,
// whole when it fits the budget; otherwise the lines around the question's words,
// then the rest in order until the budget is used.
function focused(index, conversationId, question, { budgetTokens = DEFAULT_BUDGET_TOKENS } = {}) {
  const conv = index.getConversation(conversationId);
  const empty = { intent: null, recency: false, listing: false, mode: 'focused', expansion: [], words: [], searched: 0, conversations: 0, excerpts: [], context: '', focus: conv ? conv.title || 'Untitled conversation' : null };
  if (!conv) return empty;
  const lines = conv.lines || [], budget = Math.max(1500, Math.round(budgetTokens * CHARS_PER_TOKEN));
  const header = `${conv.title || 'Untitled conversation'} — ${dateLabel(conv.start)}`, summary = conv.summary ? `Summary: ${conv.summary}` : '';
  const rows = lines.map((l, i) => { const text = String(l.text || '').replace(/\s+/g, ' ').trim().slice(0, MAX_LINE_CHARS); const speaker = speakerLabel(l.speaker); return { i, l, text, speaker, cost: text.length + 24 }; }).filter(r => r.text);
  let keep = rows;
  if (rows.reduce((t, r) => t + r.cost, header.length + summary.length) > budget) {
    const terms = new Set(queryWords(question)), wanted = new Set();
    rows.forEach((r, k) => { if (words(r.text).some(w => terms.has(w))) for (let j = Math.max(0, k - WINDOW); j <= Math.min(rows.length - 1, k + WINDOW); j++) wanted.add(j); });
    let used = header.length + summary.length; const chosen = new Set();
    for (const k of [...wanted].sort((a, b) => a - b)) { if (used + rows[k].cost > budget) break; chosen.add(k); used += rows[k].cost; }
    for (let k = 0; k < rows.length && used < budget; k++) if (!chosen.has(k) && used + rows[k].cost <= budget) { chosen.add(k); used += rows[k].cost; }
    keep = [...chosen].sort((a, b) => a - b).map(k => rows[k]);
  }
  const excerpts = keep.map((r, k) => ({ n: k + 1, row: `[${k + 1}] ${clock(r.l.at)}${r.speaker ? ` ${r.speaker}:` : ''} ${r.text}`, line: r.i, at: r.l.at, text: r.text, speaker: r.speaker || null, sessionId: r.l.sessionId, offset: r.l.offset, conversationId: conv.id, kind: conv.kind, title: conv.title || 'Untitled conversation', day: conv.day, header, summary }));
  if (!excerpts.length && summary) excerpts.push({ n: 1, row: `[1] ${summary}`, line: -2, at: conv.start, text: conv.summary, speaker: null, conversationId: conv.id, kind: conv.kind, title: conv.title || 'Untitled conversation', day: conv.day, header, summary: '' });
  const partial = keep.length < rows.length ? ` (excerpts: ${keep.length} of ${rows.length} lines)` : '';
  const context = excerpts.length ? [`### ${header}${conv.kind === 'limitless' ? ' (imported from Limitless)' : ''}${partial}`, ...(summary ? [summary] : []), ...excerpts.map(e => e.row)].join('\n') : '';
  return { ...empty, conversations: excerpts.length ? 1 : 0, excerpts, context };
}

const SYSTEM = 'You answer questions about the user\'s own recorded conversations (a wearable microphone and PC recordings). '
  + 'Use ONLY the numbered excerpts provided. Transcripts can contain speech-recognition mistakes; read them for meaning. '
  + 'Cite every fact with the excerpt numbers in square brackets, like [3] or [2][5]. '
  + 'If the excerpts do not contain the answer, say so plainly and suggest what to search for instead. Never invent people, dates or quotes. '
  + 'Answer concisely in plain prose or short bullet points.';
const NO_THINK = ' /no_think';

function buildMessages(question, retrieval, history = [], now = new Date(), { think = false } = {}) {
  const turns = [];
  for (const t of history.slice(-HISTORY_TURNS)) {
    if (t.role === 'user' && typeof t.content === 'string') turns.push({ role: 'user', content: t.content.slice(0, 2000) });
    if (t.role === 'assistant' && typeof t.content === 'string') turns.push({ role: 'assistant', content: stripThink(t.content).replace(/\[\d+\]/g, '').slice(0, 2000) });
  }
  const when = now.toLocaleString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const scope = retrieval.focus ? ` The user opened this question from one capture, "${String(retrieval.focus).slice(0, 200)}": answer about that conversation.` : retrieval.intent ? ` The question is about ${retrieval.intent.label}.` : '';
  const order = retrieval.recency ? ' Conversations are listed NEWEST FIRST: the first one is the most recent relevant conversation; prefer it when asked about the last or latest one.'
    : retrieval.listing ? ' Conversations are in date order; look through all of them before counting or listing.' : '';
  const recorded = retrieval.excerpts.length
    ? `Excerpts from ${retrieval.conversations} conversation${retrieval.conversations === 1 ? '' : 's'} (numbers are citation ids; times are local).${order}\n\n${retrieval.context}`
    : 'No matching excerpts were found in the recordings.';
  // Questions about using UnWind: the matching user guide sections (no citation numbers).
  const body = retrieval.guide ? `${recorded}\n\nUnWind user guide (for questions about using the app itself; answer those from here, without citation numbers):\n\n${retrieval.guide}` : recorded;
  return [{ role: 'system', content: `${SYSTEM}${think ? '' : NO_THINK} Now is ${when}.${scope}` }, ...turns, { role: 'user', content: `${body}\n\nQuestion: ${question}` }];
}

// The excerpt numbers an answer cites, in order of first use, mapped to where they point.
function citations(answer, excerpts) {
  const byN = new Map(excerpts.map(e => [e.n, e]));
  const out = [], seen = new Set();
  for (const m of String(answer || '').matchAll(/\[(\d{1,3})\]/g)) {
    const n = Number(m[1]); if (seen.has(n) || !byN.has(n)) continue;
    seen.add(n); const e = byN.get(n);
    out.push({ n, conversationId: e.conversationId, kind: e.kind, title: e.title, day: e.day, at: e.at, line: e.line, speaker: e.speaker, text: e.text.slice(0, 300), ...(e.sessionId ? { sessionId: e.sessionId, offset: e.offset } : {}) });
  }
  return out;
}

// LM Studio reports the loaded context window; other servers do not. Excerpt budget in tokens.
async function contextBudget(endpoint, model, { answerTokens = MAX_ANSWER_TOKENS } = {}) {
  try {
    const base = localEndpoint(endpoint).replace(/\/v1$/, '');
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 4000);
    const r = await fetch(`${base}/api/v0/models/${encodeURIComponent(model).replace(/%2F/g, '/')}`, { signal: controller.signal, redirect: 'error' }).finally(() => clearTimeout(timer));
    if (!r.ok) return DEFAULT_BUDGET_TOKENS;
    const info = await r.json();
    const ctx = Number(info?.loaded_context_length || info?.max_context_length);
    if (!Number.isFinite(ctx) || ctx <= 0) return DEFAULT_BUDGET_TOKENS;
    return Math.max(800, Math.min(12000, Math.floor(ctx - answerTokens - 1800)));
  } catch { return DEFAULT_BUDGET_TOKENS; }
}

const CONNECTION_LOST = /ECONNREFUSED|ECONNRESET|ECONNABORTED|EPIPE|UND_ERR_SOCKET|UND_ERR_CLOSED|fetch failed|socket hang up|other side closed|terminated/i;
// Streams an OpenAI-compatible chat completion; onDelta gets the visible text so far (think blocks removed).
// think: let a reasoning model think first (bigger budget; onReasoning fires once it starts).
async function complete(endpoint, model, messages, { onDelta = () => {}, onReasoning = () => {}, signal, think = false } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), think ? 2 * REQUEST_TIMEOUT_MS : REQUEST_TIMEOUT_MS);
  const abort = () => controller.abort();
  signal?.addEventListener?.('abort', abort);
  let raw = '', reasoning = 0, finish = '';
  // Thinking models (Qwen 3.5, DeepSeek R1) ignore "/no_think" in LM Studio and can spend the
  // whole answer budget reasoning; reasoning_effort "none" turns that off where supported.
  // A server that rejects the field gets the request again without it.
  const post = withEffort => fetch(`${localEndpoint(endpoint)}/chat/completions`, {
    method: 'POST', signal: controller.signal, redirect: 'error', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages, temperature: think ? 0.4 : 0.2, max_tokens: think ? THINK_ANSWER_TOKENS : MAX_ANSWER_TOKENS, stream: true, ...(withEffort ? { reasoning_effort: think ? 'low' : 'none' } : {}) }),
  });
  const failure = async response => { let reason = ''; try { const d = JSON.parse(await response.text()); reason = String(d?.error?.message || d?.error || d?.message || '').slice(0, 300); } catch { /* none */ } return reason; };
  const finished = () => {
    const text = stripThink(raw);
    if (!text.trim() && (reasoning || /<think>/i.test(raw))) throw new Error(`${model} spent its whole answer reasoning and wrote no answer. Turn off "thinking" for this model in LM Studio, or choose a model without it.`);
    if (!text.trim() && finish === 'length') throw new Error('The answer was cut off before it started. Try a shorter question.');
    return text;
  };
  try {
    let response = await post(true);
    if (!response.ok) {
      let reason = await failure(response);
      if (response.status === 400 && /reasoning/i.test(reason)) { response = await post(false); reason = response.ok ? '' : await failure(response); }
      if (!response.ok) {
        if (/fail(?:ed|s)? to load|not (?:loaded|found)|no models? (?:is |are )?loaded|model_not_found/i.test(reason)) throw new Error(`The local AI server could not load ${model}. Open LM Studio and load the model, or pick another one in Settings → Local AI.`);
        throw new Error(`The local AI server answered ${response.status}${reason ? `: ${reason}` : ''}.`);
      }
    }
    const type = response.headers.get('content-type') || '';
    if (!/event-stream/.test(type)) {
      const data = await response.json(), choice = data?.choices?.[0];
      raw = String(choice?.message?.content || ''); reasoning = (choice?.message?.reasoning_content || choice?.message?.reasoning) ? 1 : 0; finish = choice?.finish_reason || '';
      onDelta(stripThink(raw)); return finished();
    }
    const reader = response.body.getReader(); const decoder = new TextDecoder(); let buffer = '';
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim(); buffer = buffer.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim(); if (payload === '[DONE]') continue;
        try {
          const choice = JSON.parse(payload)?.choices?.[0], delta = choice?.delta || {};
          if (choice?.finish_reason) finish = choice.finish_reason;
          if (delta.reasoning_content || delta.reasoning) { if (!reasoning) onReasoning(); reasoning++; }
          if (typeof delta.content === 'string' && delta.content) {
            raw += delta.content;
            const visible = stripThink(raw);
            if (!visible && /<think>/i.test(raw) && !reasoning) { reasoning++; onReasoning(); }
            onDelta(visible);
          }
        } catch { /* partial line */ }
      }
    }
    return finished();
  } catch (error) {
    if (signal?.aborted) throw Object.assign(new Error('Stopped.'), { stopped: true });
    if (error.name === 'AbortError') throw new Error('The local AI server did not answer in time.');
    if (CONNECTION_LOST.test(`${error.cause?.code || ''} ${error.code || ''} ${error.message || ''} ${error.cause?.message || ''}`)) throw new Error('No local AI server is running at that address. Start LM Studio\'s server (or Ollama) and try again.');
    throw error;
  } finally { clearTimeout(timer); signal?.removeEventListener?.('abort', abort); }
}

// ---------- Query expansion (no meaning search) ----------
const EXPAND_PROMPT = 'You help search transcripts of spoken conversations. Given a question, reply with ONLY a JSON array of up to 8 '
  + 'single words or two-word phrases that people would actually SAY in a conversation on that topic (synonyms, names, specific related terms), '
  + 'not including words already in the question. Example for "scripture": ["bible","psalm","verse","gospel","prayer","jesus","church","lord"]. /no_think';
// Related words from the model's reply: a JSON array, or a comma/line list as a fallback.
function parseExpansion(text, exclude = []) {
  const t = stripThink(text);
  let items = null;
  const m = t.match(/\[[\s\S]*?\]/);
  if (m) { try { const v = JSON.parse(m[0]); if (Array.isArray(v)) items = v.filter(x => typeof x === 'string'); } catch { /* not JSON */ } }
  if (!items) items = t.replace(/^[^:\n]*:\s*/, '').split(/[,\n;]+/);
  const skip = new Set(exclude), out = [];
  for (const item of items.slice(0, 16)) for (const w of words(item)) if (w.length > 2 && !STOP.has(w) && !skip.has(w) && !out.includes(w) && !/^\d+$/.test(w)) out.push(w);
  return out.slice(0, 12);
}
async function expandQuery(endpoint, model, question, { timeout = EXPAND_TIMEOUT_MS, signal } = {}) {
  const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), timeout);
  const abort = () => controller.abort(); signal?.addEventListener?.('abort', abort);
  const post = withEffort => fetch(`${localEndpoint(endpoint)}/chat/completions`, {
    method: 'POST', signal: controller.signal, redirect: 'error', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'system', content: EXPAND_PROMPT }, { role: 'user', content: String(question).slice(0, 500) }], temperature: 0, max_tokens: 120, stream: false, ...(withEffort ? { reasoning_effort: 'none' } : {}) }),
  });
  try {
    let r = await post(true);
    if (r.status === 400) r = await post(false);
    if (!r.ok) return [];
    const data = await r.json();
    return parseExpansion(String(data?.choices?.[0]?.message?.content || ''), queryWords(question));
  } catch { return []; } finally { clearTimeout(timer); signal?.removeEventListener?.('abort', abort); }
}

// Everything retrieval needs from outside, then retrieve(): meaning hits when
// meaning search is usable, else related words from the chat model.
async function gather(index, question, { semantic = null, endpoint = '', model = '', now = new Date(), budgetTokens, previousQuestions = [], expand = expandQuery, signal } = {}) {
  const previous = previousQuestions[previousQuestions.length - 1] || '';
  const qw = queryWords(question);
  const followUp = !!previous && (qw.length === 0 || (qw.length < 2 && ANAPHORA.test(question)));
  const text = followUp ? `${previous} ${question}` : question;
  const intent = dateIntent(question, now) || (followUp ? dateIntent(previous, now) : null);
  let hits = [], expansion = [], meaning = false;
  if (semantic?.usable?.() && (qw.length || followUp)) {
    try { hits = await semantic.search(text, { limit: 80, from: intent?.from ?? null, to: intent?.to ?? null }); meaning = true; } catch { hits = []; }
  }
  if (!meaning && endpoint && model && (qw.length || followUp)) expansion = await expand(endpoint, model, text, { signal });
  return retrieve(index, question, { now, budgetTokens, previousQuestions, semantic: hits, expansion });
}

// Chat storage helpers (the chats live in the encrypted library).
const MAX_CHATS = 200, MAX_TURNS = 200;
function chatTitle(question) { const t = String(question || '').replace(/\s+/g, ' ').trim(); return t.length > 80 ? t.slice(0, 77) + '…' : t || 'New chat'; }
function chatSummary(c) { const last = c.messages[c.messages.length - 1]; return { id: c.id, title: c.title, createdAt: c.createdAt, updatedAt: c.updatedAt, turns: c.messages.filter(m => m.role === 'user').length, preview: last ? stripThink(last.content).slice(0, 160) : '', ...(c.focus ? { focus: c.focus } : {}) }; }

module.exports = { dateIntent, queryWords, questionIntent, stripThink, retrieve, focused, gather, buildMessages, citations, contextBudget, complete, expandQuery, parseExpansion, chatTitle, chatSummary, MAX_CHATS, MAX_TURNS, DEFAULT_BUDGET_TOKENS, MAX_ANSWER_TOKENS, THINK_ANSWER_TOKENS };
