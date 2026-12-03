'use strict';
// The user guide (docs/USER_GUIDE.md, shipped as resources/USER_GUIDE.md): the
// Help page shows it, and Ask reads the sections that match a question about
// using the app, so it can guide people who are stuck.
const fs = require('node:fs');
const path = require('node:path');
const { words } = require('./search.cjs');

function guidePath({ packaged = false, resourcesPath = '', appRoot = path.join(__dirname, '..') } = {}) {
  return packaged ? path.join(resourcesPath, 'USER_GUIDE.md') : path.join(appRoot, 'docs', 'USER_GUIDE.md');
}
let cached = null;
function loadGuide(options) {
  if (cached && cached.options === JSON.stringify(options || {})) return cached.text;
  let text = '';
  try { text = fs.readFileSync(guidePath(options), 'utf8'); } catch { text = ''; }
  cached = { options: JSON.stringify(options || {}), text };
  return text;
}

// Sections split at ## and ### headings; each keeps its heading path.
function sections(text) {
  const out = []; let h2 = '', current = null;
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^(#{2,3})\s+(.*)$/.exec(line);
    if (m) { if (m[1] === '##') h2 = m[2].trim(); current = { title: m[1] === '##' ? h2 : `${h2} › ${m[2].trim()}`, body: [] }; out.push(current); continue; }
    if (current) current.body.push(line);
  }
  return out.map(s => ({ title: s.title, text: s.body.join('\n').trim() })).filter(s => s.text);
}

// Questions about the app itself rather than about what was said.
const HELP = /\b(how (do|can|should) i|how to|where (is|are|do|can)|what does|what is the|why (does|is|did|can'?t|won'?t)|can i|is there a way|help me|settings?|button|menu|page|screen|pendant local|unwind|the app|this app|export|import|sync(ing)?|connect(ing|ed)?|pair(ing)?|transcri\w*|categor(y|ies)|dark mode|theme|font|text size|download|record this pc|captures|reminders?|ask page|chat|restart|microphone|battery|storage|free (up )?space|duplicates?|recovery key|encrypt\w*|limitless (export|history|import)|mcp|calendar|meetings?)\b/i;
function isHelpQuestion(question) { return HELP.test(String(question || '')); }

// The best-matching sections within maxChars (heading words count four times).
function helpContext(text, question, { maxChars = 3500, limit = 4 } = {}) {
  const q = new Set(words(String(question || '')).filter(w => w.length > 2));
  if (!q.size) return '';
  const scored = sections(text).map(s => {
    const head = words(s.title), body = words(s.text);
    let score = 0; for (const w of new Set(head)) if (q.has(w)) score += 4; for (const w of new Set(body)) if (q.has(w)) score += 1;
    return { ...s, score };
  }).filter(s => s.score > 0).sort((a, b) => b.score - a.score).slice(0, limit);
  const out = []; let used = 0;
  for (const s of scored) { const block = `### ${s.title}\n${s.text}`; if (used + block.length > maxChars) { if (!out.length) out.push(block.slice(0, maxChars)); break; } out.push(block); used += block.length; }
  return out.join('\n\n');
}

module.exports = { guidePath, loadGuide, sections, isHelpQuestion, helpContext };
