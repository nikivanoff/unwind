'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const x = require('../electron/exports.cjs');
const ask = require('../electron/ask.cjs');

function pcm(values, channels = 1) { const b = Buffer.alloc(values.length * 2); values.forEach((v, i) => b.writeInt16LE(v, i * 2)); return x.wavFile(b, { channels, sampleRate: 4 }); }

test('a capture is stitched from the stretch of each part it spans, in order', () => {
  const one = pcm([1, 2, 3, 4, 5, 6, 7, 8]), two = pcm([10, 20, 30, 40, 50, 60, 70, 80]);
  const out = x.parseWav(x.stitch([{ wav: one, offset: 0.5, duration: 1 }, { wav: two, offset: 0, duration: 0.5 }]));
  assert.deepEqual([...Array(out.data.length / 2)].map((_, i) => out.data.readInt16LE(i * 2)), [3, 4, 5, 6, 10, 20]);
  assert.equal(out.sampleRate, 4); assert.equal(out.channels, 1);
});

test('mono and stereo parts join as stereo; different sample rates are refused', () => {
  const mono = pcm([5, 6]), stereo = pcm([1, 2, 3, 4], 2);
  const out = x.parseWav(x.stitch([{ wav: mono, offset: 0 }, { wav: stereo, offset: 0 }]));
  assert.equal(out.channels, 2);
  assert.deepEqual([...Array(out.data.length / 2)].map((_, i) => out.data.readInt16LE(i * 2)), [5, 5, 6, 6, 1, 2, 3, 4]);
  const other = x.wavFile(Buffer.alloc(4), { channels: 1, sampleRate: 8 });
  assert.throws(() => x.stitch([{ wav: mono, offset: 0 }, { wav: other, offset: 0 }]), /different sample rates/);
  assert.throws(() => x.stitch([]), /no saved audio/);
});

test('transcripts export as Markdown for an LLM and as plain text', () => {
  const c = { title: 'Team sync', start: new Date(2026, 10, 30, 9, 5).getTime(), duration: 600, summary: 'Planned the beta.', actionItems: [{ text: 'Send the build', due: 'Friday' }], categories: ['Work'],
    lines: [{ at: new Date(2026, 10, 30, 9, 5).getTime(), text: 'Morning  all', speaker: 'You', section: 'Intro' }, { at: new Date(2026, 10, 30, 9, 6).getTime(), text: 'Hi', speaker: '0' }] };
  const md = x.transcript(c, 'md');
  assert.match(md, /^# Team sync\n/); assert.match(md, /- Categories: Work/); assert.match(md, /## Summary\n\nPlanned the beta\./);
  assert.match(md, /- Send the build \(due Friday\)/); assert.match(md, /### Intro\n\n- 09:05 You: Morning all/); assert.match(md, /- 09:06 Speaker 1: Hi/);
  const txt = x.transcript(c, 'txt');
  assert.match(txt, /^Team sync\r\n/); assert.match(txt, /\[Intro\]\r\n09:05 You: Morning all\r\n/);
  assert.equal(x.safeFilename('a/b:c?'), 'a_b_c_');
});

test('Ask from one capture reads that capture whole, or its matching lines when it is long', () => {
  const conv = { id: 'c1', title: 'Budget call', start: 0, day: '2026-11-30', kind: 'conversation', lines: Array.from({ length: 6 }, (_, i) => ({ at: i * 1000, text: `line ${i} about ${i === 4 ? 'the lease' : 'other things'}`, speaker: 'You' })) };
  const index = { getConversation: id => (id === 'c1' ? conv : null) };
  const whole = ask.focused(index, 'c1', 'what about the lease?');
  assert.equal(whole.excerpts.length, 6); assert.equal(whole.conversations, 1); assert.equal(whole.focus, 'Budget call');
  assert.match(ask.buildMessages('what about the lease?', whole)[0].content, /opened this question from one capture, "Budget call"/);
  conv.lines = Array.from({ length: 4000 }, (_, i) => ({ at: i, text: i === 3000 ? 'we signed the lease today' : `filler sentence number ${i} with nothing in it`, speaker: '' }));
  const long = ask.focused(index, 'c1', 'when was the lease signed?', { budgetTokens: 1000 });
  assert.ok(long.excerpts.length < 4000); assert.ok(long.excerpts.some(e => /signed the lease/.test(e.text)), 'the matching line is kept');
  assert.match(long.context, /excerpts: \d+ of 4000 lines/);
  assert.equal(ask.focused(index, 'missing', 'x').excerpts.length, 0);
});

test('an Ask chat exports every question, answer and cited source, as Markdown or text', () => {
  const at = new Date(2026, 11, 2, 9, 30).getTime();
  const chat = { title: 'Budget  talk', createdAt: new Date(2026, 11, 2, 10, 0).toISOString(), focus: { title: 'Team sync' }, messages: [
    { role: 'user', content: 'What did we decide?' },
    { role: 'assistant', content: 'You agreed on **$400** [1].\n- Send the sheet', citations: [{ n: 1, title: 'Team sync', at, speaker: 'You', text: 'Let us  cap it at 400' }] },
    { role: 'user', content: 'And then?' },
    { role: 'assistant', content: '', error: 'The model stopped.' }] };
  const md = x.chatTranscript(chat, 'md');
  assert.match(md, /^# Budget talk\n/);
  assert.match(md, /- About: Team sync/);
  assert.match(md, /## Q: What did we decide\?\n\nYou agreed on \*\*\$400\*\* \[1\]\.\n- Send the sheet/);
  assert.match(md, /\*\*Sources\*\*\n\n- \[1\] Team sync \(.+, You\): "Let us cap it at 400"/);
  assert.match(md, /## Q: And then\?\n\n_No answer: The model stopped\._\n$/);
  const txt = x.chatTranscript(chat, 'txt');
  assert.match(txt, /^Budget talk\r\n/);
  assert.match(txt, /Q: What did we decide\?\r\n\r\nA: You agreed on/);
  assert.match(txt, /Sources:\r\n\r\n\[1\] Team sync/);
  assert.ok(!/[^\r]\n/.test(txt), 'text export uses Windows line endings only, inside answers too');
  assert.match(x.chatTranscript({ messages: [] }, 'md'), /^# Ask chat\n\n\n_No questions yet\._\n$/);
});
