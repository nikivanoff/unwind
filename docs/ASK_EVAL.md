# Ask eval

How we measure whether Ask finds the right moments and answers from them, instead of
judging it by feel. Started 2026-12-02.

## What is measured

The library is fictional: the nine demo captures (`scripts/demo/demo_content.cjs`) plus
sixteen decoy conversations that reuse their people and words on other days
(`tests/evals/ask_corpus.cjs`). "Now" is Tuesday 2026-12-01, 20:00. The questions
(`tests/evals/ask_questions.cjs`) come in eight kinds:

| Kind | Tests | Example |
|---|---|---|
| fact | one detail in one conversation | How much extra would quartz countertops cost? |
| date | "yesterday", "this morning", "Nov 27" | What did Luis say yesterday? (not the older bathroom call) |
| recency | the newest of several | When did I last talk to Luis? |
| listing | every match, counted | How many times did I talk with Luis? |
| followup | leans on the question before | (after "When is my check-up?") And what should I bring? |
| paraphrase | no words shared with the answer | What will the renovation cost me? |
| decoy | the answer is in the near miss | When is my dentist cleaning? (not the clinic check-up) |
| none | not in the library | When is my flight to Tokyo? |

Each question names the transcript lines a right answer needs, what a right answer says,
and what it must never say (a decoy's number, an invented price).

**Retrieval** (`node --test tests/test_ask_eval.cjs`, in `npm test`, no model): are those
lines among the excerpts Ask gives the model? Keyword search only, as on a PC without
meaning search. The gate fails when a question that passes in
`tests/evals/ask_baseline.json` stops passing. After an improvement, refresh the baseline
with `node tests/test_ask_eval.cjs --write-baseline` in the same commit.

**Answers** (`node scripts/eval_ask.cjs`, needs the local model, about 20 minutes on an
RTX 5060 laptop): the whole Ask path as the app runs it (meaning search plus keywords,
the app's prompt and request), against its own `llama-server` with the models the app
installed. Per question: the answer says the right thing; it cites at least one excerpt
from the right conversation; it says nothing forbidden; for "none" questions it says the
recordings do not contain it and cites nothing. Results, answers included, go to
`tests/evals/results/`.

## Results

Answers: Qwen3.5 9B (Q4_K_M) on an RTX 5060 laptop GPU, nomic-embed for meaning search.

| Date | Ask code | Retrieval (keyword, gate) | Answers | Right conversation cited | "Not found" when right | Median answer | Results file |
|---|---|---|---|---|---|---|---|
| 2026-12-02 | 0.3.5 + follow-up fix | 47/52 | 49/57 (53/57 under today's refusal rule) | 49/52 | 1/5 (5/5) | 12.0 s | `tests/evals/results/ask-baseline-2026-12-02.json` |
| 2026-12-02 | + month, morning and "happened" fixes | 49/52 | **55/57** | 51/52 | 5/5 | 10.8 s | `tests/evals/results/ask-2026-12-02-after-fixes.json` |

The first run counted a "not found" answer that cited related excerpts as a failure; the
rule now allows it ("the Lisbon talk [18] has no price") and reports the count instead
(3 of 5 in the second run). The grocery question was reworded between the runs: asked on
Tuesday evening, "tonight's list" was Monday's, so the date filter was right and the
question was wrong.

Still failing in the second run:
- **guests**: the answer mixes in episode eleven's guest (a decoy) and names segment
  titles from the summary; the lines naming the guests never reach the model (see below).
- **vacation**: right answer (Lisbon, March), but no citations. A model slip, not
  retrieval; watch whether it repeats.

## What the first run found

- **Follow-ups never borrowed the question before.** The pattern that spots "it, that,
  she, and" in `electron/ask.cjs` held a backspace byte where `\b` was meant, from Ask's
  first commit. "When is it due?" after a question about Dana searched for "due" alone.
  Fixed; `tests/test_ask.cjs` covers it, and `tests/test_source_hygiene.cjs` now fails on
  any control character in a source file (the same slip had weakened a UI test).
- **Any word starting like a month was dropped from searches.** The filter removed every
  word whose first three letters spell a month: Maya, Julia, Mark, June, "marketing",
  "decision", "novel", and March itself. "What did Maya say about the marketing decision?"
  searched for nothing. Fixed: only month names are dropped, and only inside a date
  ("Nov 20th"); tests in `tests/test_ask.cjs`.
- **"This morning" meant the whole day, and "happened" was searched as a word.** Fixed:
  this morning is until noon, this afternoon noon to five, this evening after five;
  "happen(s/ed/ing)" is a stop word.
- **Long conversations lose context.** In the 129-line podcast brainstorm, lines with a
  question word are kept without their neighbours, so "who are the guests?" gets the line
  that says "guests" but not the next lines that name them. Open: giving rare-word lines
  their neighbours did not help here (the question words are common in that conversation
  and the answer lines share none); the next try is meaning search's chunk windows.
- **Paraphrases need meaning search.** With keywords alone, "What will the renovation cost
  me?" finds nothing; with meaning search it is answered and cited. PCs without the
  embedding model should get query expansion; the answer eval measures both.
