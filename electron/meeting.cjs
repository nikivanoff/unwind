'use strict';
// "Record this PC": what other apps play (Google Meet, WebEx, Zoom, Teams…,
// captured with Windows loopback) plus the microphone. The window captures and
// sends 16 kHz 16-bit stereo PCM (left = microphone = "You", right = other
// apps = "Others"); this module keeps it in memory, seals a stereo WAVE into the
// encrypted vault every PART_SECONDS (and on stop, suspend or quit), and queues
// each part for transcription with the channels transcribed separately.
// Unencrypted audio never touches the disk; a crash loses at most the part in
// memory. Recording never starts on its own.
const crypto = require('node:crypto');

const RATE = 16000, CHANNELS = 2, BYTES_PER_FRAME = 4;
const PART_SECONDS = 300;
const MAX_CHUNK_BYTES = 2 * 1024 * 1024;
const MIN_PART_SECONDS = 1;

function wave(pcm) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + pcm.length, 4); header.write('WAVE', 8);
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20);
  header.writeUInt16LE(CHANNELS, 22); header.writeUInt32LE(RATE, 24); header.writeUInt32LE(RATE * BYTES_PER_FRAME, 28);
  header.writeUInt16LE(BYTES_PER_FRAME, 32); header.writeUInt16LE(16, 34);
  header.write('data', 36); header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

class MeetingRecorder {
  // deps: {library(), vault, persist, broadcast, note, canTranscribe(), transcribe(session), now()}
  constructor(deps) {
    this.deps = { now: Date.now, ...deps };
    this.active = null;      // {id, startedAt, partStart, part, chunks[], bytes, microphone, title}
    this.armed = false;      // permissions open only between start and stop
    this.queue = [];         // session ids waiting for transcription
    this.timer = null;
  }

  snapshot() {
    const a = this.active;
    return a ? { active: true, startedAt: new Date(a.startedAt).toISOString(), seconds: Math.round(this.elapsed()), parts: a.part - 1, microphone: a.microphone, ...(a.eventId ? { eventId: a.eventId } : {}) }
      : { active: false, queued: this.queue.length };
  }

  elapsed() {
    const a = this.active;
    return a ? a.sealedSeconds + a.bytes / (RATE * BYTES_PER_FRAME) : 0;
  }

  // title/eventId: started for a calendar meeting (auto-record): named after it.
  start({ microphone = true, title = '', eventId = '' } = {}) {
    if (this.active) throw new Error('This PC is already being recorded.');
    if (typeof microphone !== 'boolean') throw new Error('Invalid microphone choice.');
    const now = this.deps.now();
    const named = typeof title === 'string' && title.trim() ? title.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
    this.active = { id: crypto.randomUUID(), startedAt: now, partStart: now, part: 1, chunks: [], bytes: 0, sealedSeconds: 0, microphone,
      eventId: typeof eventId === 'string' ? eventId.slice(0, 300) : '',
      title: named || `PC recording · ${new Date(now).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}` };
    this.armed = true;
    this.deps.broadcast();
    return { ...this.snapshot(), recordingId: this.active.id };
  }

  // One chunk of interleaved 16-bit stereo PCM (base64) from the window.
  chunk({ recordingId, pcm } = {}) {
    const a = this.active;
    if (!a || recordingId !== a.id) return { accepted: false };   // stopped meanwhile: ignore
    if (typeof pcm !== 'string' || pcm.length > MAX_CHUNK_BYTES * 2) throw new Error('Invalid audio chunk.');
    const data = Buffer.from(pcm, 'base64');
    if (data.length % BYTES_PER_FRAME) throw new Error('Invalid audio chunk.');
    a.chunks.push(data); a.bytes += data.length;
    if (a.bytes >= PART_SECONDS * RATE * BYTES_PER_FRAME) this.seal();
    return { accepted: true };
  }

  // Seal what is in memory as one encrypted part (a no-op when nearly empty).
  seal() {
    const a = this.active;
    if (!a || a.bytes < MIN_PART_SECONDS * RATE * BYTES_PER_FRAME) { if (a) { a.chunks = []; a.bytes = 0; } return null; }
    const pcm = Buffer.concat(a.chunks), seconds = pcm.length / (RATE * BYTES_PER_FRAME);
    a.chunks = []; a.bytes = 0;
    const sid = crypto.randomUUID(), start = a.partStart, end = start + Math.round(seconds * 1000);
    const audio = wave(pcm);
    this.deps.vault.writeAudio(sid, audio);
    const s = { id: sid, title: a.part > 1 ? `${a.title} · Part ${a.part}` : a.title, createdAt: new Date(start).toISOString(),
      source: 'pc', captureMode: 'meeting', meetingId: a.id, partIndex: a.part, status: 'ready', duration: seconds, segments: [],
      userEdited: false, audioFormat: 'wav', bytes: audio.length + 33, recordedStart: start, recordedEnd: end, timeline: [[0, start]],
      speakers: a.microphone ? ['You', 'Others'] : ['Others'] };
    const library = this.deps.library();
    library.sessions.unshift(s);
    try { this.deps.persist(); } catch (e) { library.sessions = library.sessions.filter(x => x.id !== sid); throw e; }
    a.part += 1; a.partStart = end; a.sealedSeconds += seconds;
    this.queue.push(sid);
    this.kick();
    return s;
  }

  stop(reason = 'user') {
    if (!this.active) return this.snapshot();
    let sealed = null, error = null;
    try { sealed = this.seal(); } catch (e) { error = e; }
    const parts = this.active.part - 1;
    this.active = null; this.armed = false;
    this.deps.broadcast();
    if (reason === 'suspend') this.deps.note('Windows suspended. The PC recording was stopped and saved.');
    if (error) throw error;
    return { ...this.snapshot(), saved: parts, lastPart: sealed?.id || null };
  }

  // Transcribe queued parts one at a time whenever no other transcription runs.
  kick() {
    if (this.timer) return;
    const run = () => {
      this.timer = null;
      const library = this.deps.library();
      this.queue = this.queue.filter(sid => { const s = library.sessions.find(x => x.id === sid); return s && !library.tombstones.includes(sid) && !(s.segments && s.segments.length) && !s.userEdited; });
      if (!this.queue.length) return;
      if (!this.deps.canTranscribe()) { this.timer = setTimeout(run, 5000); this.timer.unref?.(); return; }
      const s = library.sessions.find(x => x.id === this.queue[0]);
      this.queue.shift();
      Promise.resolve(this.deps.transcribe(s)).catch(() => {}).finally(() => this.kick());
    };
    this.timer = setTimeout(run, 0); this.timer.unref?.();
  }

  recover() {
    // Parts saved before an app restart that never got a transcript.
    const library = this.deps.library();
    for (const s of library.sessions) if (s.source === 'pc' && s.captureMode === 'meeting' && !(s.segments && s.segments.length) && !s.userEdited && !s.transcriptionCompletedAt && s.status !== 'error' && !library.tombstones.includes(s.id)) this.queue.push(s.id);
    if (this.queue.length) this.kick();
  }
}

module.exports = { MeetingRecorder, wave, PART_SECONDS, RATE };
