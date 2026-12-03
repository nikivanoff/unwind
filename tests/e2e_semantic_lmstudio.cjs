'use strict';
// Manual end-to-end check against a real local AI server (NOT part of the unit tests):
//   node tests/e2e_semantic_lmstudio.cjs [endpoint] [chatModel]
// Builds a SYNTHETIC library (an old Bible study that says "scripture", newer Psalm 23
// talks that never do, plus unrelated filler), embeds it with the server's embedding
// model into an encrypted store in a temp folder, and asks the question that failed:
// "What was the last conversation regarding scripture about?" The answer must cite the
// newest Psalm conversation. Also runs the no-embeddings path (query expansion) and
// the "think it through" path. Reads nothing of the real library.
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
const { SearchIndex } = require('../electron/search.cjs');
const { SemanticIndex, listEmbedModels, hybridSearch } = require('../electron/semantic.cjs');
const ask = require('../electron/ask.cjs');

const args = process.argv.slice(2).filter(a => !a.startsWith('--'));
const endpoint = args[0] || 'http://127.0.0.1:1234/v1';
const chatModel = args[1] || 'qwen/qwen3.5-9b';
const T = s => new Date(s).getTime();
const NOW = new Date('2026-11-28T15:00:00');
function conversation(id, start, title, lines) {
  return { id, start: T(start), end: T(start) + lines.length * 45000, title, spans: [{ sessionId: 's1', offset: 0, duration: 600, start: T(start) }],
    lines: lines.map((text, i) => ({ at: T(start) + i * 45000, text, sessionId: 's1', offset: i * 45, speaker: i % 2 ? 'Others' : 'You' })) };
}
const FILLER = [
  ['Grocery run', ['We need eggs, milk and some bread.', 'Did you want the oat milk or regular?', 'Regular is fine, and grab bananas.', 'I will also pick up coffee filters.']],
  ['Car maintenance', ['The check engine light came on again.', 'It might be the oxygen sensor, the mechanic said.', 'Let us book it in for Tuesday morning.', 'They quoted about two hundred dollars.']],
  ['Work standup', ['The deployment is blocked on the database migration.', 'I will pair with Sam on the schema change.', 'Release is pushed to Thursday.', 'Any other blockers? No, that is it.']],
  ['Dinner plans', ['How about tacos tonight?', 'We had tacos on Monday, maybe pasta.', 'Pasta with the leftover sauce works.', 'I will start the water at six.']],
  ['Kids soccer', ['Practice moved to the north field.', 'Bring the orange slices for halftime.', 'The coach wants them there by nine.', 'Do not forget the shin guards.']],
  ['Budget talk', ['We went over on restaurants this month.', 'Let us cap eating out at three hundred.', 'The electric bill was higher too.', 'Maybe we switch the thermostat schedule.']],
];
function library() {
  const convs = [
    conversation('c_study_oct', '2026-10-06T19:00:00', 'Tuesday Bible study', [
      'Tonight we are reading scripture from the book of Romans, chapter eight.',
      'What does it mean that nothing can separate us from the love of God?',
      'I think Paul is saying our suffering is temporary compared to the glory ahead.',
      'Let us each pick one scripture verse to memorize this week.',
      'I will take Romans eight twenty eight.']),
    conversation('c_psalm_nov26', '2026-11-26T08:15:00', 'Morning devotional', [
      'This morning I read Psalm twenty three again.',
      'The Lord is my shepherd, I shall not want.',
      'He makes me lie down in green pastures, he leads me beside still waters.',
      'It reminded me to slow down and trust more.']),
    conversation('c_psalm_nov27', '2026-11-27T20:30:00', 'Going through Psalm 23 with Grandma', [
      'Grandma asked if we could go through Psalm twenty three verse by verse.',
      'Verse one, the Lord is my shepherd, means he provides everything we need.',
      'Verse four, even though I walk through the valley of the shadow of death, I will fear no evil.',
      'She said that verse got her through the hospital stay last spring.',
      'Thy rod and thy staff, they comfort me. The rod protects and the staff guides.',
      'Verse six, surely goodness and mercy shall follow me all the days of my life.',
      'We prayed together afterwards and she asked me to read it to her again on Sunday.']),
  ];
  let day = 1;
  for (let rep = 0; rep < 4; rep++) for (const [title, lines] of FILLER) {
    const d = new Date(2026, 9, Math.min(28, day++), 12, 0, 0);
    convs.push(conversation(`c_fill_${rep}_${title.replace(/\W+/g, '_')}`, d.toISOString(), title, lines));
  }
  return convs;
}

async function main() {
  const convs = library();
  const index = new SearchIndex({ conversations: () => convs, sessions: () => [{ id: 's1', source: 'pendant' }], history: () => null });
  await index.ready();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pendant-semantic-e2e-'));
  const file = path.join(dir, 'semantic.enc'), key = crypto.randomBytes(32);
  const models = await listEmbedModels(endpoint);
  console.log('embedding models offered:', models);
  const semantic = new SemanticIndex({ searchIndex: () => index, config: () => ({ endpoint, model: '' }), file, key });
  let t = Date.now();
  await semantic.update();
  const s = semantic.status();
  console.log(`embedded ${s.documents} conversations / ${s.chunks} chunks with ${s.model} (dim ${s.dim}) in ${Date.now() - t} ms; store ${s.bytes} bytes encrypted`);
  if (s.state !== 'ready') throw new Error(`semantic state ${s.state}: ${s.error}`);
  // Resume / incremental: a second pass embeds nothing; a reload reads the encrypted file.
  t = Date.now(); await semantic.update(); console.log(`second pass (nothing changed): ${Date.now() - t} ms`);
  const reloaded = new SemanticIndex({ searchIndex: () => index, config: () => ({ endpoint, model: '' }), file, key });
  reloaded.load(); console.log('reloaded from encrypted file:', reloaded.status().chunks, 'chunks');
  if (fs.readFileSync(file).includes(Buffer.from('Psalm'))) throw new Error('store is not encrypted');

  const question = 'What was the last conversation regarding scripture about?';
  const hits = await semantic.search(question, { limit: 10 });
  console.log('meaning hits:', hits.slice(0, 5).map(h => `${h.id} ${h.score.toFixed(3)}`).join(' | '), `(${semantic.lastQueryMs.toFixed(2)} ms scan)`);
  const page = await hybridSearch(index, semantic, 'scripture', { limit: 20 });
  console.log('Search page "scripture":', page.results.map(r => `${r.id}${r.related ? '(related)' : ''}`).join(', '));

  const run = async (label, opts, think = false) => {
    const started = Date.now();
    const retrieval = await ask.gather(index, question, { now: NOW, endpoint, model: chatModel, ...opts });
    const messages = ask.buildMessages(question, retrieval, [], NOW, { think });
    let thought = false;
    const answer = await ask.complete(endpoint, chatModel, messages, { think, onReasoning: () => { thought = true; } });
    const cites = ask.citations(answer, retrieval.excerpts);
    const ids = [...new Set(cites.map(c => c.conversationId))];
    const ok = ids.includes('c_psalm_nov27') && ids[0] === 'c_psalm_nov27';
    console.log(`\n=== ${label}: mode ${retrieval.mode}${retrieval.expansion.length ? ` [${retrieval.expansion.join(', ')}]` : ''}, recency ${retrieval.recency}, ${retrieval.conversations} conversations read: ${[...new Set(retrieval.excerpts.map(e => e.conversationId))].join(', ')}`);
    console.log(answer.trim());
    console.log(`cited: ${ids.join(', ')}${think ? ` · reasoning seen: ${thought}` : ''} · ${Date.now() - started} ms · ${ok ? 'PASS' : 'FAIL'}`);
    return ok;
  };
  const results = [];
  const thinkOnly = process.argv.includes('--think-only');
  if (!thinkOnly) {
    results.push(await run('hybrid (meaning search)', { semantic }));
    results.push(await run('keyword + query expansion (no embedding model)', { semantic: null }));
  }
  results.push(await run('hybrid, think it through', { semantic }, true));
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
  if (!results.every(Boolean)) process.exitCode = 1;
}
main().catch(e => { console.error(e); process.exitCode = 1; });
