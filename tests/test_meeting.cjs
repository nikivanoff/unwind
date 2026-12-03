'use strict';
// "Record this PC": encrypted 5-minute stereo parts, You/Others speakers, own transcription queue.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { MeetingRecorder, wave, PART_SECONDS, RATE } = require('../electron/meeting.cjs');
const { segments } = require('../electron/core.cjs');
const { buildConversations } = require('../electron/conversations.cjs');

function harness({ canTranscribe = () => true } = {}) {
  const library = { sessions: [], tombstones: [], settings: {} };
  const written = new Map(), transcribed = [], notes = [];
  let now = Date.UTC(2026, 10, 27, 18, 0, 0), persisted = 0, broadcasts = 0;
  const recorder = new MeetingRecorder({
    library: () => library, vault: { writeAudio: (sid, data) => written.set(sid, data) },
    persist: () => { persisted++; }, broadcast: () => { broadcasts++; }, note: text => notes.push(text),
    canTranscribe, transcribe: s => { transcribed.push(s.id); s.segments = [{ start: 0, end: 1, text: 'x' }]; return Promise.resolve(); },
    now: () => now,
  });
  return { recorder, library, written, transcribed, notes, tick: ms => { now += ms; }, get persisted() { return persisted; }, get broadcasts() { return broadcasts; } };
}
const pcm = seconds => Buffer.alloc(seconds * RATE * 4, 1).toString('base64');
const settle = () => new Promise(r => setTimeout(r, 20));

test('recording starts only when asked, and the window gets its recording id', () => {
  const h = harness();
  assert.equal(h.recorder.snapshot().active, false);
  assert.equal(h.recorder.armed, false, 'no microphone or PC-audio permission before Start');
  const started = h.recorder.start({ microphone: true });
  assert.equal(started.active, true);
  assert.match(started.recordingId, /^[0-9a-f-]{36}$/);
  assert.equal(h.recorder.armed, true);
  assert.throws(() => h.recorder.start(), /already being recorded/);
});

test('audio becomes encrypted stereo parts every five minutes and on stop', async () => {
  const h = harness();
  const { recordingId } = h.recorder.start({ microphone: true });
  for (let i = 0; i < PART_SECONDS / 20; i++) h.recorder.chunk({ recordingId, pcm: pcm(20) });
  assert.equal(h.library.sessions.length, 1, 'a full part is sealed at once');
  h.recorder.chunk({ recordingId, pcm: pcm(20) }); h.recorder.chunk({ recordingId, pcm: pcm(22) });
  const stopped = h.recorder.stop();
  assert.equal(stopped.saved, 2);
  assert.equal(h.recorder.armed, false, 'permissions close at Stop');
  const [second, first] = h.library.sessions;
  for (const s of [first, second]) {
    assert.equal(s.source, 'pc'); assert.equal(s.captureMode, 'meeting'); assert.equal(s.audioFormat, 'wav');
    const audio = h.written.get(s.id);
    assert.equal(audio.subarray(0, 4).toString(), 'RIFF'); assert.equal(audio.readUInt16LE(22), 2, 'stereo: microphone left, PC right');
    assert.equal(audio.readUInt32LE(24), 16000);
  }
  assert.equal(first.duration, PART_SECONDS); assert.equal(second.duration, 42);
  assert.equal(second.recordedStart, first.recordedEnd, 'parts follow each other on the wall clock');
  assert.deepEqual(first.timeline, [[0, first.recordedStart]]);
  assert.match(second.title, /Part 2$/);
  await settle();
  assert.deepEqual(h.transcribed.sort(), [first.id, second.id].sort(), 'each part is queued for transcription');
});

test('chunks for a stopped or other recording are ignored, and malformed ones refused', () => {
  const h = harness();
  const { recordingId } = h.recorder.start();
  assert.equal(h.recorder.chunk({ recordingId: 'stale', pcm: pcm(1) }).accepted, false);
  assert.throws(() => h.recorder.chunk({ recordingId, pcm: Buffer.alloc(3).toString('base64') }), /Invalid audio chunk/);
  h.recorder.stop();
  assert.equal(h.recorder.chunk({ recordingId, pcm: pcm(1) }).accepted, false);
  assert.equal(h.library.sessions.length, 0, 'less than a second of audio is not a recording');
});

test('Windows suspend seals the recording and says so', () => {
  const h = harness();
  const { recordingId } = h.recorder.start({ microphone: false });
  h.recorder.chunk({ recordingId, pcm: pcm(5) });
  h.recorder.stop('suspend');
  assert.equal(h.library.sessions.length, 1);
  assert.deepEqual(h.library.sessions[0].speakers, ['Others'], 'no microphone: only the PC side');
  assert.match(h.notes[0], /suspended/);
});

test('transcription waits while another one runs, and resumes queued parts after a restart', async () => {
  let free = false;
  const h = harness({ canTranscribe: () => free });
  const { recordingId } = h.recorder.start();
  h.recorder.chunk({ recordingId, pcm: pcm(3) });
  h.recorder.stop();
  await settle();
  assert.deepEqual(h.transcribed, []);
  // A new process (app restart) finds the untranscribed part.
  const again = new MeetingRecorder({ library: () => h.library, vault: {}, persist() {}, broadcast() {}, note() {}, canTranscribe: () => true,
    transcribe: s => { h.transcribed.push(s.id); s.segments = [{ start: 0, end: 1, text: 'x' }]; } });
  again.recover();
  await settle();
  assert.deepEqual(h.transcribed, [h.library.sessions[0].id]);
  free = true;
});

test('a transcript keeps speakers as short single-line names (You / Others, or names given in Lifelog)', () => {
  const out = segments([{ start: 0, end: 1, text: 'a', speaker: 'You' }, { start: 1, end: 2, text: 'b', speaker: 'Others' }, { start: 2, end: 3, text: 'c', speaker: ' Grace'+String.fromCharCode(10)+'Smith ' }, { start: 3, end: 4, text: 'd', speaker: 'x'.repeat(80) }, { start: 4, end: 5, text: 'e', speaker: '   ' }, { start: 5, end: 6, text: 'f', speaker: 7 }]);
  assert.deepEqual(out.map(s => s.speaker), ['You', 'Others', 'Grace Smith', 'x'.repeat(60), undefined, undefined]);
});

test('Lifelog lines of a PC recording carry the speaker', () => {
  const start = Date.UTC(2026, 10, 27, 18, 0, 0);
  const s = { id: '11111111-1111-4111-8111-111111111111', title: 'PC recording', createdAt: new Date(start).toISOString(), source: 'pc', captureMode: 'meeting', status: 'ready',
    duration: 60, recordedStart: start, recordedEnd: start + 60000, timeline: [[0, start]],
    segments: [{ start: 1, end: 2, text: 'Hi there', speaker: 'Others' }, { start: 3, end: 4, text: 'Hello', speaker: 'You' }] };
  const [conversation] = buildConversations([s], {});
  assert.deepEqual(conversation.lines.map(l => [l.speaker, l.text]), [['Others', 'Hi there'], ['You', 'Hello']]);
});

test('the meeting operations are allowed while the app is busy, and exposed to the window', () => {
  const main = fs.readFileSync(path.resolve(__dirname, '../electron/main.cjs'), 'utf8');
  const readOnly = main.match(/const readOnly=\[([^\]]*)\]/)[1];
  for (const op of ['startMeeting', 'meetingChunk', 'stopMeeting']) assert.ok(readOnly.includes(`'${op}'`), `${op} is never refused during a pendant copy`);
  const preload = fs.readFileSync(path.resolve(__dirname, '../electron/preload.cjs'), 'utf8');
  for (const op of ['startMeeting', 'meetingChunk', 'stopMeeting']) assert.ok(preload.includes(`'${op}'`));
  assert.match(main, /params\.channels='split'/);
  assert.match(main, /\(permission==='media'\|\|permission==='display-capture'\)&&meetingRecorder\.armed/, 'media is allowed only while armed');
});

test('a WAVE header describes 16 kHz 16-bit stereo', () => {
  const data = wave(Buffer.alloc(16));
  assert.equal(data.length, 60); assert.equal(data.readUInt32LE(40), 16); assert.equal(data.readUInt16LE(34), 16);
});
