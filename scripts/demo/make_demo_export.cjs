'use strict';
// Builds a FICTIONAL demo library as an UnWind export folder (format
// 'pendant-local-export', version 1; docs/EXPORT_FORMAT.md) for showcase
// screenshots. Every person, product and conversation here is invented.
// Usage: node scripts/demo/make_demo_export.cjs [outDir]   (default: a new folder under os.tmpdir())
// Prints the folder path on stdout.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { CAPTURES, CATEGORIES } = require('./demo_content.cjs');

const RATE = 8000; // 8 kHz mono 16-bit keeps the files small
const MODEL = 'qwen3-8b';
const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');
const pad = n => String(n).padStart(2, '0');
const dayKey = ms => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };

// Low, steady room noise (deterministic) so the waveform is not a flat line.
function wav(seconds, seed) {
  const n = Math.round(seconds * RATE), data = Buffer.alloc(n * 2);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < n; i++) { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; data.writeInt16LE(((x % 241) - 120), i * 2); }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8); h.write('fmt ', 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(RATE, 24);
  h.writeUInt32LE(RATE * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

function build() {
  const sessions = [], ai = {}, captureCategories = {}, audio = new Map(), byKey = {};
  CAPTURES.forEach((c, k) => {
    const [y, mo, d] = c.day.split('-').map(Number);
    const start = new Date(y, mo - 1, d, c.time[0], c.time[1], c.time[2] || 0).getTime();
    // Deterministic UUID v4-shaped ids (the vault only accepts UUID session ids).
    const h = sha256(`unwind-demo-${c.key}`);
    const id = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
    let t = 1.2; const segments = [];
    for (const [speaker, text] of c.lines) {
      const len = Math.max(1.4, text.split(/\s+/).length / 2.6);
      segments.push({ start: +t.toFixed(2), end: +(t + len).toFixed(2), text, speaker });
      t += len + 0.5;
    }
    const duration = Math.ceil(t + 1.5);
    const end = start + duration * 1000;
    sessions.push({
      id, title: `Pendant recording ${c.day} ${pad(c.time[0])}:${pad(c.time[1])}`, createdAt: new Date(end + 90000).toISOString(),
      source: 'pendant', captureMode: 'stored', status: 'ready', duration, bytes: duration * RATE * 2 + 44, audioFormat: 'wav',
      segments, userEdited: false, model: 'large-v3-turbo', transcriptionCompletedAt: new Date(end + 240000).toISOString(),
      recordedStart: start, recordedEnd: end, timeline: [[0, start]],
    });
    audio.set(id, wav(duration, k * 7919 + 17));
    const cid = `c_${id}_0`;
    const linesHash = crypto.createHash('sha256').update(c.lines.map(l => l[1].trim()).join('\n')).digest('hex').slice(0, 32);
    ai[cid] = { title: c.ai.title, summary: c.ai.summary, sections: c.ai.sections.map(([title, startLine]) => ({ title, startLine })), actionItems: c.ai.actionItems, hash: linesHash, model: MODEL, at: new Date(end + 600000).toISOString() };
    captureCategories[cid] = c.categories;
    byKey[c.key] = { cid, id, start, segments, title: c.ai.title };
  });
  return { sessions, ai, captureCategories, audio, byKey };
}

// A citation to line i of a demo capture, in the shape electron/ask.cjs citations() stores.
function cite(byKey, n, key, i) {
  const c = byKey[key], s = c.segments[i];
  const at = c.start + Math.round(s.start * 1000);
  return { n, conversationId: c.cid, kind: 'conversation', title: c.title, day: dayKey(at), at, line: i, speaker: s.speaker, text: s.text, sessionId: c.id, offset: s.start };
}
const findLine = (byKey, key, needle) => { const i = byKey[key].segments.findIndex(s => s.text.includes(needle)); if (i < 0) throw new Error(`demo line not found: ${key} / ${needle}`); return i; };

function askChats(byKey) {
  const iso = (key, plusMin) => new Date(byKey[key].start + plusMin * 60000).toISOString();
  const L = (key, needle) => findLine(byKey, key, needle);
  const promises = [
    cite(byKey, 1, 'standup', L('standup', 'I will send the release notes')),
    cite(byKey, 2, 'kitchen', L('kitchen', 'I will confirm by Friday')),
    cite(byKey, 3, 'oneonone', L('oneonone', 'I will write up the onboarding')),
    cite(byKey, 4, 'doctor', L('doctor', 'bring the form')),
    cite(byKey, 5, 'dinner', L('dinner', 'I will look at flights')),
  ];
  const kitchen = [
    cite(byKey, 1, 'kitchen', L('kitchen', 'comes to eighteen four')),
    cite(byKey, 2, 'kitchen', L('kitchen', 'six to seven weeks')),
    cite(byKey, 3, 'kitchen', L('kitchen', 'quartz')),
    cite(byKey, 4, 'kitchen', L('kitchen', 'I will confirm by Friday')),
  ];
  return [
    {
      id: 'ask_demo0000000001', title: 'What did I promise to do this week?', createdAt: iso('podcast', 95), updatedAt: iso('podcast', 96),
      messages: [
        { role: 'user', content: 'What did I promise to do this week?', at: iso('podcast', 95) },
        { role: 'assistant', at: iso('podcast', 96), model: MODEL,
          content: 'You made five commitments across Monday and Tuesday:\n\n1. **Send the Atlas release notes** to the team before Thursday\'s go/no-go [1].\n2. **Confirm the kitchen quote** with Luis by Friday, once you have picked the countertop [2].\n3. **Write up the onboarding checklist** Dana asked for, also due Friday [3].\n4. **Bring the intake form** to the rescheduled appointment on Thursday morning [4].\n5. **Look at flights to Lisbon** for the long weekend in March [5].\n\nThe first three have a Friday deadline, so Thursday is the busiest day.',
          citations: promises, retrieved: { conversations: 5, excerpts: 14, scope: 'this week', words: 0, mode: 'keyword', newestFirst: false } },
      ],
    },
    {
      id: 'ask_demo0000000002', title: 'Summarize the kitchen quote call', createdAt: iso('dinner', 40), updatedAt: iso('dinner', 41),
      focus: { conversationId: byKey.kitchen.cid, title: byKey.kitchen.title },
      messages: [
        { role: 'user', content: 'Summarize the kitchen quote call', at: iso('dinner', 40) },
        { role: 'assistant', at: iso('dinner', 41), model: MODEL,
          content: 'Luis walked you through his quote for the kitchen remodel:\n\n- **Price:** $18,400 all in, including cabinets, plumbing moves and disposal [1].\n- **Timeline:** six to seven weeks once materials arrive, starting mid-January at the earliest [2].\n- **Choice still open:** quartz or butcher block for the counters; quartz adds about $1,100 [3].\n\nYou agreed to confirm by Friday so he can hold the January slot [4].',
          citations: kitchen, retrieved: { conversations: 1, excerpts: 22, scope: null, words: 0, mode: 'focused', newestFirst: false } },
      ],
    },
  ];
}

function main() {
  const out = process.argv[2] ? path.resolve(process.argv[2]) : fs.mkdtempSync(path.join(os.tmpdir(), 'unwind-demo-export-'));
  fs.mkdirSync(out, { recursive: true });
  const { sessions, ai, captureCategories, audio, byKey } = build();
  const library = { sessions, tombstones: [], conversationEdits: {}, categories: CATEGORIES, captureCategories, askChats: askChats(byKey), ai, aiReminders: {}, reminderStatus: {}, settings: {} };
  const files = [];
  const write = (rel, data) => { const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8'); const file = path.join(out, ...rel.split('/')); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, buf); files.push({ path: rel, bytes: buf.length, sha256: sha256(buf) }); };
  write('library.json', JSON.stringify(library, null, 1));
  for (const [id, buf] of audio) write(`audio/${id}.wav`, buf);
  write('README.md', '# UnWind demo export\n\nA fictional demo library for screenshots. No real people or recordings.\n');
  const manifest = { format: 'pendant-local-export', formatVersion: 1, appVersion: '0.3.0', exportedAt: new Date().toISOString(), includesAudio: true, counts: { recordings: sessions.length, audioFiles: audio.size, historyFiles: 0 }, files };
  fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify(manifest, null, 1));
  return out;
}

if (require.main === module) console.log(main());
module.exports = { main };
