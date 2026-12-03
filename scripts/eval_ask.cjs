'use strict';
// Ask eval, answer half: runs every question in tests/evals/ask_questions.cjs the way
// the app does (meaning search + keyword retrieval, ask.gather; the app's prompt,
// ask.buildMessages; the app's request, ask.complete) against llama-server on this
// PC, and scores each answer (tests/evals/ask_eval.cjs answerScore).
//
// It starts its own llama-server processes (chat and embeddings, on free ports) from
// runtime/llama, picks the device with the app's own tier rule (llm_engine chooseTier),
// and stops them at the end. Nothing is sent off this PC. The library is fictional.
//
// Usage: node scripts/eval_ask.cjs [--chat <gguf>] [--embed <gguf>] [--device auto|none|Vulkan1]
//                                   [--only id,id] [--no-semantic] [--out <file.json>]
// Default models: the ones the app installed under %LOCALAPPDATA%\UnWind\llm\models.
// Prints a table and writes the full results (answers included) as JSON.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const ask = require('../electron/ask.cjs');
const { SemanticIndex } = require('../electron/semantic.cjs');
const { parseDevices, chooseTier, MODELS } = require('../electron/llm_engine.cjs');
const e = require('../tests/evals/ask_eval.cjs');

const ROOT = path.resolve(__dirname, '..');
const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const flag = name => process.argv.includes(`--${name}`);
const modelsDir = path.join(process.env.LOCALAPPDATA || os.homedir(), 'UnWind', 'llm', 'models');
const exe = path.join(ROOT, 'runtime', 'llama', process.platform === 'win32' ? 'llama-server.exe' : 'llama-server');

async function freePort() {
  const net = require('node:net');
  return new Promise((resolve, reject) => { const s = net.createServer(); s.unref(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
}

async function server(args, label) {
  const port = await freePort();
  const child = spawn(exe, ['--host', '127.0.0.1', '--port', String(port), '--no-webui', ...args], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let log = '';
  child.stderr.on('data', d => { log = (log + d).slice(-4000); });
  const started = Date.now();
  for (;;) {
    if (child.exitCode !== null) throw new Error(`${label} server exited:\n${log}`);
    try { const r = await fetch(`http://127.0.0.1:${port}/health`); if (r.ok) break; } catch { /* not up yet */ }
    if (Date.now() - started > 180000) { child.kill(); throw new Error(`${label} server did not start:\n${log}`); }
    await new Promise(r => setTimeout(r, 500));
  }
  console.error(`${label} ready on ${port} in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  return { port, child, endpoint: `http://127.0.0.1:${port}/v1` };
}

(async () => {
  const chatPath = arg('chat', [MODELS.large, MODELS.small].map(m => path.join(modelsDir, m.file)).find(p => fs.existsSync(p)));
  const embedPath = arg('embed', path.join(modelsDir, MODELS.embed.file));
  if (!chatPath || !fs.existsSync(chatPath)) throw new Error('No chat model found; pass --chat <gguf>.');
  let device = arg('device', 'auto');
  if (device === 'auto') device = chooseTier({ devices: parseDevices(execFileSync(exe, ['--list-devices'], { encoding: 'utf8', timeout: 30000 })) }).device || 'none';
  const gpu = device !== 'none';
  const only = arg('only') ? new Set(arg('only').split(',')) : null;
  const semanticOn = !flag('no-semantic') && fs.existsSync(embedPath);
  const chatModel = path.basename(chatPath, '.gguf');
  const servers = [];
  const stopAll = () => servers.forEach(s => { try { s.child.kill(); } catch { /* gone */ } });
  process.on('SIGINT', () => { stopAll(); process.exit(130); });
  try {
    const chat = await server(['-m', chatPath, '--jinja', '--device', device, '-ngl', gpu ? '99' : '0', '-c', gpu ? '16384' : '8192'], 'chat');
    servers.push(chat);
    let embed = null;
    if (semanticOn) { embed = await server(['-m', embedPath, '--embeddings', '--device', 'none', '-ngl', '0', '-c', '2048', '-b', '2048', '-ub', '2048'], 'embed'); servers.push(embed); }

    const { index, convs } = await e.buildIndex();
    let semantic = null;
    if (embed) {
      semantic = new SemanticIndex({ searchIndex: () => index, config: () => ({ endpoint: embed.endpoint, model: path.basename(embedPath, '.gguf') }), pauseMs: 0 });
      await semantic.update();
      if (!semantic.usable()) throw new Error('Meaning search did not build: ' + JSON.stringify(semantic.status()));
    }
    const now = new Date(e.NOW);
    const rows = [];
    for (const q of e.QUESTIONS) {
      if (only && !only.has(q.id)) continue;
      const previousQuestions = q.follows ? [q.follows] : [];
      const t0 = Date.now();
      const retrieval = await ask.gather(index, q.q, { semantic, endpoint: chat.endpoint, model: chatModel, now, previousQuestions });
      const history = q.follows ? [{ role: 'user', content: q.follows }] : [];
      let answer = '', error = '';
      try { answer = await ask.complete(chat.endpoint, chatModel, ask.buildMessages(q.q, retrieval, history, now)); } catch (err) { error = err.message; }
      const ms = Date.now() - t0;
      const ret = q.cat === 'none' ? { pass: null } : e.retrievalScore(convs, q, retrieval);
      const ans = error ? { pass: false, error } : e.answerScore(convs, q, retrieval, answer);
      rows.push({ id: q.id, cat: q.cat, q: q.q, mode: retrieval.mode, excerpts: retrieval.excerpts.length, retrieved: ret.pass, missing: ret.missing || [], pass: ans.pass, score: ans, ms, answer });
      console.log(`${ans.pass ? 'PASS' : 'FAIL'} ${q.cat.padEnd(10)} ${q.id.padEnd(17)} ret:${ret.pass === null ? '-' : ret.pass ? 'y' : 'n'} ${String(ms).padStart(6)} ms  ${error || JSON.stringify(ans).slice(0, 120)}`);
    }
    const s = e.summarize(rows);
    const retr = rows.filter(r => r.retrieved !== null);
    const report = {
      at: new Date().toISOString(), chat: chatModel, embed: semanticOn ? path.basename(embedPath, '.gguf') : null, device,
      questions: rows.length, answerScore: `${s.total}/${s.of}`, by: s.by,
      retrieval: `${retr.filter(r => r.retrieved).length}/${retr.length}`,
      citationSupport: `${rows.filter(r => r.cat !== 'none' && r.score.supported).length}/${rows.filter(r => r.cat !== 'none').length}`,
      refusals: `${rows.filter(r => r.cat === 'none' && r.pass).length}/${rows.filter(r => r.cat === 'none').length}`,
      citedWhileRefusing: rows.filter(r => r.cat === 'none' && r.score.cited > 0).length,
      medianMs: rows.map(r => r.ms).sort((a, b) => a - b)[Math.floor(rows.length / 2)],
      rows,
    };
    const out = arg('out', path.join(ROOT, 'tests', 'evals', 'results', `ask-${report.at.slice(0, 16).replace(/[:T]/g, '-')}.json`));
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
    console.log(`\nAnswers ${report.answerScore} · retrieval ${report.retrieval} · cited the right conversation ${report.citationSupport} · said "not found" when right ${report.refusals} · median ${report.medianMs} ms`);
    console.log(JSON.stringify(report.by));
    console.log('wrote', path.relative(ROOT, out));
  } finally { stopAll(); }
})().catch(err => { console.error(err.message || err); process.exitCode = 1; });
