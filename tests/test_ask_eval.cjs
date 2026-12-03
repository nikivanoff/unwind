'use strict';
// Ask eval, retrieval half (no model needed): for each question in
// tests/evals/ask_questions.cjs, are the lines a right answer needs among the
// excerpts Ask would give the model? The gate fails when a question that passes in
// tests/evals/ask_baseline.json stops passing (a changed failure set).
// A question that starts passing is reported; refresh the baseline with
//   node tests/test_ask_eval.cjs --write-baseline
// The answer half needs the local model: node scripts/eval_ask.cjs (docs/ASK_EVAL.md).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const e = require('./evals/ask_eval.cjs');

const BASELINE = path.join(__dirname, 'evals', 'ask_baseline.json');

async function run() {
  const { index, convs } = await e.buildIndex();
  const rows = [];
  for (const q of e.QUESTIONS) {
    if (q.cat === 'none') continue; // nothing to retrieve; scored on the answer only
    const s = e.retrievalScore(convs, q, e.retrieve(index, q));
    rows.push({ id: q.id, cat: q.cat, pass: s.pass, missing: s.missing, excerpts: s.excerpts });
  }
  return rows;
}

if (process.argv.includes('--write-baseline')) {
  run().then(rows => {
    const old = fs.existsSync(BASELINE) ? JSON.parse(fs.readFileSync(BASELINE, 'utf8')) : {};
    const summary = e.summarize(rows);
    fs.writeFileSync(BASELINE, JSON.stringify({ ...old, retrieval: { passing: rows.filter(r => r.pass).map(r => r.id).sort(), score: `${summary.total}/${summary.of}`, by: summary.by } }, null, 2) + '\n');
    console.log('retrieval', summary.total, '/', summary.of);
  });
} else {
  test('Ask retrieval eval: no question that passed in the baseline fails now', async () => {
    const rows = await run(), baseline = JSON.parse(fs.readFileSync(BASELINE, 'utf8')).retrieval;
    const was = new Set(baseline.passing);
    const regressed = rows.filter(r => was.has(r.id) && !r.pass).map(r => `${r.id} (missing ${r.missing.join('; ')})`);
    const improved = rows.filter(r => !was.has(r.id) && r.pass).map(r => r.id);
    const s = e.summarize(rows);
    console.log(`Ask retrieval eval: ${s.total}/${s.of} (baseline ${baseline.score})${improved.length ? '; newly passing: ' + improved.join(', ') + ' (refresh the baseline)' : ''}`);
    assert.deepEqual(regressed, [], 'questions that used to find their lines');
    assert.ok(rows.length >= 50, 'the question set is not silently emptied');
  });
}
