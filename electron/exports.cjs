'use strict';
// Exports of one capture (a Lifelog/Captures conversation): its audio stitched
// from the stretches of each part file it spans, and its transcript as Markdown
// (for an LLM) or plain text. Pure functions; main.cjs reads the vault and asks
// where to save.

// Minimal RIFF/WAVE reader: PCM only (format 1), any channel count, 16-bit.
function parseWav(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') throw new Error('Not a WAVE file.');
  let at = 12, fmt = null, data = null;
  while (at + 8 <= buf.length) {
    const id = buf.toString('ascii', at, at + 4), size = buf.readUInt32LE(at + 4), body = at + 8;
    if (body + size > buf.length && id !== 'data') throw new Error('Truncated WAVE chunk.');
    if (id === 'fmt ') fmt = { format: buf.readUInt16LE(body), channels: buf.readUInt16LE(body + 2), sampleRate: buf.readUInt32LE(body + 4), bits: buf.readUInt16LE(body + 14) };
    else if (id === 'data') { data = buf.subarray(body, Math.min(buf.length, body + size)); break; }
    at = body + size + (size & 1);
  }
  if (!fmt || !data) throw new Error('WAVE file has no format or data.');
  if (fmt.format !== 1 || fmt.bits !== 16 || !fmt.channels || !fmt.sampleRate) throw new Error('Only 16-bit PCM audio can be stitched.');
  return { ...fmt, data };
}

function wavFile(pcm, { channels, sampleRate }) {
  const header = Buffer.alloc(44), frame = channels * 2;
  header.write('RIFF', 0); header.writeUInt32LE(36 + pcm.length, 4); header.write('WAVE', 8);
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22); header.writeUInt32LE(sampleRate, 24); header.writeUInt32LE(sampleRate * frame, 28);
  header.writeUInt16LE(frame, 32); header.writeUInt16LE(16, 34);
  header.write('data', 36); header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

// Same audio in another channel count: mono is copied to every channel; several
// channels are averaged down to mono (stereo pendant/PC mixes in one capture).
function rechannel(pcm, from, to) {
  if (from === to) return pcm;
  const frames = Math.floor(pcm.length / (from * 2)), out = Buffer.alloc(frames * to * 2);
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let c = 0; c < from; c++) sum += pcm.readInt16LE((f * from + c) * 2);
    const mono = Math.max(-32768, Math.min(32767, Math.round(sum / from)));
    for (let c = 0; c < to; c++) out.writeInt16LE(from === 1 ? pcm.readInt16LE(f * 2) : mono, (f * to + c) * 2);
  }
  return out;
}

// pieces: [{wav: Buffer, offset: seconds, duration: seconds}] in play order.
// The first piece's sample rate is kept; the widest channel count wins.
function stitch(pieces) {
  if (!pieces.length) throw new Error('This capture has no saved audio.');
  const parsed = pieces.map(p => ({ ...p, wav: parseWav(p.wav) }));
  const sampleRate = parsed[0].wav.sampleRate, channels = Math.max(...parsed.map(p => p.wav.channels));
  if (parsed.some(p => p.wav.sampleRate !== sampleRate)) throw new Error('The parts of this capture use different sample rates and cannot be joined into one file.');
  const chunks = parsed.map(({ wav, offset, duration }) => {
    const frame = wav.channels * 2, frames = Math.floor(wav.data.length / frame);
    const start = Math.max(0, Math.min(frames, Math.round((offset || 0) * sampleRate)));
    const end = Number.isFinite(duration) && duration > 0 ? Math.max(start, Math.min(frames, start + Math.round(duration * sampleRate))) : frames;
    return rechannel(wav.data.subarray(start * frame, end * frame), wav.channels, channels);
  });
  return wavFile(Buffer.concat(chunks), { channels, sampleRate });
}

const pad = n => String(n).padStart(2, '0');
const clock = ms => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
function lengthLabel(seconds) {
  const minutes = Math.round((seconds || 0) / 60);
  if (minutes < 1) return `${Math.max(1, Math.round(seconds || 0))} sec`;
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}
const speakerLabel = s => (!s ? '' : /^\d+$/.test(String(s)) ? `Speaker ${Number(s) + 1}` : String(s));

// Transcript of one capture. Markdown keeps the structure an LLM reads well
// (title, when, summary, action items, sections, timed lines with speakers).
function transcript(c, format) {
  const when = `${new Date(c.start).toLocaleString()} · ${lengthLabel(c.duration)}`;
  const categories = Array.isArray(c.categories) && c.categories.length ? c.categories.join(', ') : '';
  const line = l => `${clock(l.at)}${l.speaker ? ` ${speakerLabel(l.speaker)}` : ''}: ${String(l.text || '').replace(/\s+/g, ' ').trim()}`;
  const lines = Array.isArray(c.lines) ? c.lines : [];
  if (format === 'md') {
    const out = [`# ${c.title || 'Untitled capture'}`, '', `- When: ${when}`];
    if (categories) out.push(`- Categories: ${categories}`);
    if (c.summary) out.push('', '## Summary', '', c.summary);
    if (Array.isArray(c.actionItems) && c.actionItems.length) out.push('', '## Action items', '', ...c.actionItems.map(a => `- ${a.text}${a.due ? ` (due ${a.due})` : ''}`));
    out.push('', '## Transcript', '');
    if (!lines.length) out.push('_No transcript yet._');
    for (const l of lines) { if (l.section) out.push('', `### ${l.section}`, ''); out.push(`- ${line(l)}`); }
    return out.join('\n') + '\n';
  }
  const out = [c.title || 'Untitled capture', when];
  if (categories) out.push(`Categories: ${categories}`);
  if (c.summary) out.push('', 'Summary:', c.summary);
  if (Array.isArray(c.actionItems) && c.actionItems.length) out.push('', 'Action items:', ...c.actionItems.map(a => `- ${a.text}${a.due ? ` (due ${a.due})` : ''}`));
  out.push('', 'Transcript:');
  if (!lines.length) out.push('(No transcript yet.)');
  for (const l of lines) { if (l.section) out.push('', `[${l.section}]`); out.push(line(l)); }
  return out.join('\r\n') + '\r\n';
}

// One Ask chat (the Ask page or the floating chat): every question and answer in
// order, each answer followed by the moments it cited. Markdown for AI tools and
// notes, or plain text. The [n] markers in an answer point at its own sources.
function chatTranscript(chat, format) {
  const md = format === 'md';
  const when = iso => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(); };
  const flat = t => String(t || '').replace(/\s+/g, ' ').trim();
  const messages = Array.isArray(chat?.messages) ? chat.messages : [];
  const title = flat(chat?.title) || 'Ask chat';
  const out = md ? [`# ${title}`, ''] : [title];
  const started = when(chat?.createdAt);
  if (started) out.push(md ? `- Started: ${started}` : `Started: ${started}`);
  if (chat?.focus?.title) out.push(md ? `- About: ${flat(chat.focus.title)}` : `About: ${flat(chat.focus.title)}`);
  if (chat?.readOnly) out.push(md ? '- Imported from Limitless (read-only)' : 'Imported from Limitless (read-only)');
  for (const m of messages) {
    if (m.role === 'user') { out.push('', md ? `## Q: ${flat(m.content)}` : `Q: ${flat(m.content)}`); continue; }
    out.push('');
    if (m.error) { out.push(md ? `_No answer: ${flat(m.error)}_` : `(No answer: ${flat(m.error)})`); continue; }
    out.push(md ? String(m.content || '').trim() : `A: ${String(m.content || '').trim()}`);
    const cites = Array.isArray(m.citations) ? m.citations : [];
    if (cites.length) {
      out.push('', md ? '**Sources**' : 'Sources:', '');
      for (const c of cites) {
        const at = Number.isFinite(c.at) ? new Date(c.at).toLocaleString() : '';
        const who = c.speaker ? `, ${flat(c.speaker)}` : '';
        out.push(`${md ? '- ' : ''}[${c.n}] ${flat(c.title)} (${at}${who}): "${flat(c.text)}"`);
      }
    }
  }
  if (!messages.length) out.push('', md ? '_No questions yet._' : '(No questions yet.)');
  const text = out.join('\n') + '\n';
  return md ? text : text.replace(/\r?\n/g, '\r\n');
}

function safeFilename(title, fallback = 'capture') {
  return String(title || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 100) || fallback;
}

module.exports = { parseWav, wavFile, rechannel, stitch, transcript, chatTranscript, safeFilename, lengthLabel };
