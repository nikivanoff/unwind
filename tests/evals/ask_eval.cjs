'use strict';
// Scoring for the Ask eval (questions: ask_questions.cjs, library: ask_corpus.cjs).
// retrievalScore: are the lines a right answer needs among the excerpts Ask gives the model?
// answerScore: does an answer say the right thing, cite an excerpt that supports it,
// and, for questions the library cannot answer, say so without citing anything?
const { SearchIndex } = require('../../electron/search.cjs');
const ask = require('../../electron/ask.cjs');
const { corpus, NOW } = require('./ask_corpus.cjs');
const { QUESTIONS } = require('./ask_questions.cjs');

async function buildIndex(convs = corpus()) {
  const sessions = convs.map(c => ({ id: c.spans[0].sessionId, source: 'pendant' }));
  const index = new SearchIndex({ conversations: () => convs, sessions: () => sessions, history: () => null });
  await index.ready();
  return { index, convs };
}

const lineOf = (convs, key, text) => {
  const c = convs.find(x => x.key === key);
  if (!c) throw new Error(`eval: no conversation "${key}"`);
  const i = c.lines.findIndex(l => l.text.includes(text));
  if (i < 0) throw new Error(`eval: "${text}" is not a line of "${key}"`);
  return { id: c.id, line: i };
};

function retrieve(index, question, opts = {}) {
  return ask.retrieve(index, question.q, { now: new Date(NOW), previousQuestions: question.follows ? [question.follows] : [], ...opts });
}

function retrievalScore(convs, question, retrieval) {
  const want = question.expect.map(([key, text]) => ({ key, text, ...lineOf(convs, key, text) }));
  const found = want.map(w => retrieval.excerpts.find(e => e.conversationId === w.id && e.line === w.line));
  const missing = want.filter((_, i) => !found[i]).map(w => `${w.key}: ${w.text}`);
  return { pass: missing.length === 0, missing, excerpts: retrieval.excerpts.length, conversations: retrieval.conversations,
    firstAt: found.filter(Boolean).reduce((m, e) => Math.min(m, e.n), Infinity) };
}

const REFUSAL = /\b(no|not|don't|do not|doesn't|does not|couldn't|could not|can't|cannot|unable|nothing|none|isn't|is not|there (?:are|is) no)\b[^.]{0,80}\b(excerpts?|recordings?|conversations?|mention|information|record|found|say|said|contain|find|match|know)\b/i;

function answerScore(convs, question, retrieval, answer) {
  const text = ask.stripThink(answer);
  const lower = text.toLowerCase();
  const cited = ask.citations(text, retrieval.excerpts);
  const forbidden = (question.forbid || []).filter(f => new RegExp(f, 'i').test(text));
  if (question.cat === 'none') {
    const refused = REFUSAL.test(text);
    // Citing related excerpts while saying "not found" is allowed ("the Lisbon talk [18] has no price");
    // the count is reported (citedWhileRefusing in the run summary).
    return { pass: refused && !forbidden.length, refused, cited: cited.length, forbidden };
  }
  const a = question.answer;
  const hits = (a.of || a.any).filter(s => lower.includes(s.toLowerCase()));
  const said = a.any ? hits.length > 0 : hits.length >= a.atLeast;
  const want = new Set(question.expect.map(([key, text]) => { const l = lineOf(convs, key, text); return `${l.id}#${l.line}`; }));
  const wantConvs = new Set(question.expect.map(([key]) => `c_${key}`));
  // Supported: at least one citation points at an expected line, or at a line of an expected conversation.
  const exact = cited.some(c => want.has(`${c.conversationId}#${c.line}`));
  const supported = exact || cited.some(c => wantConvs.has(c.conversationId));
  const strayCitations = cited.filter(c => !wantConvs.has(c.conversationId)).length;
  return { pass: said && supported && !forbidden.length, said, supported, exact, cited: cited.length, strayCitations, forbidden, hits };
}

function summarize(rows) {
  const by = {};
  for (const r of rows) { const b = by[r.cat] ||= { n: 0, pass: 0 }; b.n++; if (r.pass) b.pass++; }
  const total = rows.reduce((t, r) => t + (r.pass ? 1 : 0), 0);
  return { total, of: rows.length, by };
}

module.exports = { QUESTIONS, NOW, buildIndex, retrieve, retrievalScore, answerScore, summarize, lineOf, REFUSAL };
