'use strict';
// Conversations are derived, never stored: audio parts remain the unit of
// custody, and this view is rebuilt from their recorded timelines whenever the
// library changes. A part's timeline is [[offsetSeconds, epochMs], ...]; audio
// and wall time advance together between anchors (see worker/timeline.py).

const MIN_EPOCH_MS = 1500000000000;
const MAX_EPOCH_MS = 4102444800000;
const MAX_ANCHORS = 512;
const GAP_CHOICES = [1, 2, 3, 5, 10, 15, 30];
const DEFAULT_GAP_MINUTES = 3;
const TITLE_LIMIT = 60;
const BRIEF_SECONDS = 15;
// What Whisper-family models write for non-speech (a sink, a cough, a fan):
// bracketed sound tags, and a few stock phrases from their training subtitles.
const SOUND_TAG = /^[\s[(*♪]+.*[\])*♪\s]+$/;
const STOCK = new Set(['thank you', 'thank you very much', 'thanks', 'thanks for watching', 'thank you for watching', 'thanks for watching and see you next time', 'please subscribe', 'subscribe', 'bye', 'bye bye', 'you', 'oh', 'okay', 'ok', 'hmm', 'mm', 'mhm', 'uh', 'um', 'ah', 'huh', 'so', 'yeah', 'the end', 'music', 'applause', 'silence', 'blank audio', 'no speech', '']);
const normalizeLine = text => String(text || '').toLowerCase().replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim();
function noSpeech(lines) {
  if (!lines.length) return true;
  return lines.every(l => SOUND_TAG.test(String(l.text || '')) || STOCK.has(normalizeLine(l.text)));
}

const validEpoch = value => Number.isSafeInteger(value) && value >= MIN_EPOCH_MS && value <= MAX_EPOCH_MS;

// Returns the sanitized timeline fields of a part record, or null when absent or malformed.
function recordedTimes(value) {
  if (!value || typeof value !== 'object') return null;
  const { recordedStart, recordedEnd, timeline } = value;
  if (!validEpoch(recordedStart) || !validEpoch(recordedEnd) || recordedEnd < recordedStart) return null;
  if (!Array.isArray(timeline) || timeline.length < 1 || timeline.length > MAX_ANCHORS) return null;
  let previous = -1;
  const anchors = [];
  for (const anchor of timeline) {
    if (!Array.isArray(anchor) || anchor.length !== 2) return null;
    const [offset, at] = anchor;
    if (!Number.isFinite(offset) || offset < previous || !validEpoch(at)) return null;
    anchors.push([offset, at]);
    previous = offset;
  }
  if (anchors[0][1] !== recordedStart) return null;
  return { recordedStart, recordedEnd, timeline: anchors };
}

// Wall-clock milliseconds for a position (seconds) within a timed part. A
// position before the first anchor is placed by extrapolating back from it.
function wallTime(timeline, offset) {
  let low = 0, high = timeline.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (timeline[mid][0] <= offset) low = mid; else high = mid - 1;
  }
  const [anchorOffset, at] = timeline[low];
  return Math.round(at + (offset - anchorOffset) * 1000);
}

function gapMinutes(settings) {
  const value = settings?.conversationGapMinutes;
  return GAP_CHOICES.includes(value) ? value : DEFAULT_GAP_MINUTES;
}

function playable(s) {
  return s && s.duration > 0 && !s.evidenceOnly && !s.emptyDevice && s.status !== 'error';
}

// Continuous stretches of one session's audio, each placed on the wall clock.
function spansOf(s) {
  const times = recordedTimes(s);
  if (!times) {
    const start = Date.parse(s.createdAt);
    if (!Number.isFinite(start)) return [];
    return [{ sessionId: s.id, offset: 0, duration: s.duration, start, end: start + Math.round(s.duration * 1000), approximate: true }];
  }
  const spans = [];
  // Audio before the first clocked page still happened: place it just before that page.
  const [firstOffset, firstAt] = times.timeline[0];
  const lead = Math.min(firstOffset, s.duration);
  if (lead > 0) {
    const start = Math.round(firstAt - firstOffset * 1000);
    spans.push({ sessionId: s.id, offset: 0, duration: lead, start, end: start + Math.round(lead * 1000), approximate: false });
  }
  times.timeline.forEach(([offset, at], i) => {
    const next = i + 1 < times.timeline.length ? times.timeline[i + 1][0] : s.duration;
    const duration = Math.max(0, Math.min(next, s.duration) - offset);
    if (duration > 0) spans.push({ sessionId: s.id, offset, duration, start: at, end: at + Math.round(duration * 1000), approximate: false });
  });
  return spans;
}

function linesOf(s, span) {
  const times = recordedTimes(s);
  const lines = [];
  for (const segment of Array.isArray(s.segments) ? s.segments : []) {
    const text = typeof segment?.text === 'string' ? segment.text.trim() : '';
    if (!text || !Number.isFinite(segment.start)) continue;
    if (segment.start < span.offset || segment.start >= span.offset + span.duration) continue;
    const at = times ? wallTime(times.timeline, segment.start) : span.start + Math.round((segment.start - span.offset) * 1000);
    const speaker = typeof segment.speaker === 'string' ? segment.speaker.trim().slice(0, 60) : '';
    lines.push({ at, text, sessionId: s.id, offset: segment.start, ...(speaker ? { speaker } : {}) });
  }
  return lines;
}

// Which copy of repeated audio to keep: edited, then transcribed, then timed, then oldest.
const keepRank = s => [s.userEdited ? 0 : 1, (Array.isArray(s.segments) && s.segments.length) ? 0 : 1, recordedTimes(s) ? 0 : 1, Date.parse(s.createdAt) || 0];
function compareKeep(a, b) {
  const x = keepRank(a), y = keepRank(b);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

// Uncovered leftovers of a partly repeated span shorter than this are clock
// jitter between copies, not new audio; anything longer is always shown.
const SLIVER_MS = 3000;

// Index of the first interval in the sorted, disjoint union ending after at (or at it, when touching).
function firstEndingAfter(union, at, touching = false) {
  let low = 0, high = union.length;
  while (low < high) { const mid = (low + high) >> 1; if (union[mid][1] > at || (touching && union[mid][1] === at)) high = mid; else low = mid + 1; }
  return low;
}

// Parts of [start, end) not covered by the sorted, disjoint intervals in union.
function uncovered(start, end, union) {
  const pieces = [];
  let cursor = start;
  for (let i = firstEndingAfter(union, start); i < union.length; i++) {
    const [a, b] = union[i];
    if (a >= end) break;
    if (a > cursor) pieces.push([cursor, a]);
    cursor = Math.max(cursor, b);
    if (cursor >= end) break;
  }
  if (cursor < end) pieces.push([cursor, end]);
  return pieces;
}

// Merges [start, end] into the sorted, disjoint union in place (touching intervals join).
function addInterval(union, start, end) {
  const first = firstEndingAfter(union, start, true);
  let last = first;
  while (last < union.length && union[last][0] <= end) last++;
  if (last > first) { start = Math.min(start, union[first][0]); end = Math.max(end, union[last - 1][1]); }
  union.splice(first, last - first, [start, end]);
  return union;
}

// One pendant cannot record two things at once: where timed pendant spans
// overlap audio already shown from a better copy, that stretch is a repeat.
// Overlapped stretches are clipped away and only leftovers too short to be
// new audio are dropped; a copy counts as hidden when nothing of it is left.
function dropRepeats(spans, byId) {
  const isPendant = span => !span.approximate && byId.get(span.sessionId)?.source === 'pendant';
  // One recording at a time, best copy first. A recording is only compared with
  // OTHER recordings already shown: audio inside one part is sequential and
  // unique even when the pendant clock corrected itself backwards mid-part.
  const bySession = new Map();
  for (const span of spans.filter(isPendant)) {
    if (!bySession.has(span.sessionId)) bySession.set(span.sessionId, []);
    bySession.get(span.sessionId).push(span);
  }
  const ranks = new Map([...bySession.keys()].map(sid => [sid, keepRank(byId.get(sid))]));
  const compareRank = (x, y) => { for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; };
  const order = [...bySession.entries()].map(([sid, list]) => [sid, list.sort((a, b) => a.start - b.start)])
    .sort(([a, x], [b, y]) => compareRank(ranks.get(a), ranks.get(b)) || x[0].start - y[0].start);
  const accepted = [];
  const hiddenSessions = new Map(); // hidden copy -> copies already shown that hold its time
  const union = [];
  const shownBy = []; // [start, end, sessionId] of every accepted span
  for (const [sid, list] of order) {
    const mine = [];
    for (const span of list) {
      const pieces = uncovered(span.start, span.end, union);
      if (pieces.length === 1 && pieces[0][0] === span.start && pieces[0][1] === span.end) { mine.push(span); continue; }
      const stop = span.offset + span.duration;
      for (const [a, b] of pieces) {
        if (b - a < SLIVER_MS) continue;
        const offset = span.offset + (a - span.start) / 1000;
        const duration = b === span.end ? stop - offset : (b - a) / 1000;
        if (duration > 0) mine.push({ ...span, offset, duration, start: a, end: b });
      }
    }
    if (!mine.length) {
      const holders = new Set();
      for (const span of list) for (const [a, b, other] of shownBy) if (a < span.end && b > span.start) holders.add(other);
      hiddenSessions.set(sid, [...holders]);
    }
    for (const span of mine) { accepted.push(span); addInterval(union, span.start, span.end); shownBy.push([span.start, span.end, span.sessionId]); }
  }
  // Count whole copies with nothing left to show, not individual stretches.
  return { spans: spans.filter(span => !isPendant(span)).concat(accepted), hidden: hiddenSessions.size, hiddenCopies: [...hiddenSessions].map(([sessionId, heldBy]) => ({ sessionId, heldBy })) };
}

function deriveTitle(lines) {
  const first = lines.find(line => line.text.split(/\s+/).length >= 3) || lines[0];
  if (!first) return '';
  const sentence = first.text.split(/(?<=[.!?])\s/)[0].replace(/\s+/g, ' ').trim();
  if (sentence.length <= TITLE_LIMIT) return sentence.replace(/[.!?,;:]+$/, '');
  const cut = sentence.slice(0, TITLE_LIMIT);
  return cut.slice(0, Math.max(cut.lastIndexOf(' '), 20)).replace(/[.!?,;:]+$/, '') + '…';
}

// The pendant keeps recording room sound between conversations, so audio alone
// can run on for hours (2026-12-08: 20-30 minute silences inside one
// conversation). A timed group is cut wherever nobody spoke for longer than the
// gap setting: the talk before, the quiet stretch, and the talk after become
// separate groups (the quiet one has no speech, so Captures hides it).
const QUIET_PAD_MS = 2000;
// A part's spoken segments as [start, end] offsets, sorted, computed once per build.
function spokenSegments(s, cache) {
  let out = cache.get(s.id);
  if (out) return out;
  out = [];
  for (const segment of Array.isArray(s.segments) ? s.segments : []) {
    if (!Number.isFinite(segment?.start)) continue;
    const text = typeof segment.text === 'string' ? segment.text.trim() : '';
    if (!text || SOUND_TAG.test(text) || STOCK.has(normalizeLine(text))) continue;
    out.push([segment.start, Number.isFinite(segment.end) && segment.end > segment.start ? segment.end : segment.start]);
  }
  out.sort((a, b) => a[0] - b[0]);
  cache.set(s.id, out);
  return out;
}
function speechTimes(group, byId, cache) {
  const marks = [];
  for (const span of group.spans) {
    const segments = spokenSegments(byId.get(span.sessionId), cache);
    const stop = span.offset + span.duration;
    // first segment starting at or after the span (binary search), then walk while inside it
    let lo = 0, hi = segments.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (segments[mid][0] < span.offset) lo = mid + 1; else hi = mid; }
    for (let i = lo; i < segments.length && segments[i][0] < stop; i++) {
      const [a, b] = segments[i];
      const start = span.start + Math.round((a - span.offset) * 1000);
      const end = span.start + Math.round((Math.min(b, stop) - span.offset) * 1000);
      marks.push([start, Math.max(start, end)]);
    }
  }
  return marks.sort((a, b) => a[0] - b[0]);
}
function cutSpans(spans, from, to) {
  const out = [];
  for (const span of spans) {
    const start = Math.max(span.start, from), end = Math.min(span.end, to);
    if (end <= start) continue;
    const offset = span.offset + (start - span.start) / 1000;
    out.push({ ...span, offset, duration: Math.min((end - start) / 1000, span.offset + span.duration - offset), start, end });
  }
  return out;
}
function splitOnQuiet(group, byId, gapMs, cache) {
  if (group.approximate) return [group];
  // A part not transcribed yet would look quiet: wait until every part has its transcript.
  const members = [...new Set(group.spans.map(span => span.sessionId))].map(sid => byId.get(sid));
  if (!members.every(s => s.userEdited || (Array.isArray(s.segments) && s.segments.length > 0) || s.autoTranscription?.state === 'done')) return [group];
  const marks = speechTimes(group, byId, cache);
  const cuts = [];
  let lastEnd = null;
  for (const [start, end] of marks) {
    if (lastEnd !== null && start - lastEnd > gapMs) cuts.push([lastEnd + QUIET_PAD_MS, start - QUIET_PAD_MS]);
    lastEnd = lastEnd === null ? end : Math.max(lastEnd, end);
  }
  if (!cuts.length) return [group];
  const bounds = [group.start];
  for (const [a, b] of cuts) bounds.push(a, b);
  bounds.push(group.end);
  const pieces = [];
  for (let i = 0; i + 1 < bounds.length; i++) {
    const spans = cutSpans(group.spans, bounds[i], bounds[i + 1]);
    if (spans.length) pieces.push({ spans, start: spans[0].start, end: spans.reduce((m, s) => Math.max(m, s.end), 0), approximate: false, quiet: i % 2 === 1 });
  }
  return pieces;
}

// Groups the library's audio into conversations. Timed spans merge while the
// silence between them is at most the gap setting; untimed audio (imports,
// live captures, parts copied before timelines existed) stays on its own.
function buildConversations(sessions, settings, stats) {
  const gapMs = gapMinutes(settings) * 60000;
  const byId = new Map();
  const spans = [];
  for (const s of sessions || []) {
    if (!playable(s)) continue;
    byId.set(s.id, s);
    spans.push(...spansOf(s));
  }
  const unique = dropRepeats(spans, byId);
  if (stats) { stats.hiddenRepeats = unique.hidden; stats.hiddenCopies = unique.hiddenCopies; }
  spans.length = 0;
  spans.push(...unique.spans);
  spans.sort((a, b) => a.start - b.start || a.offset - b.offset);
  const groups = [];
  let current = null; // the latest timed group; untimed spans never join or split it
  for (const span of spans) {
    if (span.approximate) {
      groups.push({ spans: [span], start: span.start, end: span.end, approximate: true });
      continue;
    }
    if (!current || span.start - current.end > gapMs) {
      current = { spans: [], start: span.start, end: span.end, approximate: false };
      groups.push(current);
    }
    current.spans.push(span);
    current.end = Math.max(current.end, span.end);
  }
  const spoken = new Map();
  return groups.flatMap(group => splitOnQuiet(group, byId, gapMs, spoken)).map(group => {
    const lines = group.spans.flatMap(span => linesOf(byId.get(span.sessionId), span)).sort((a, b) => a.at - b.at);
    const sessionIds = [...new Set(group.spans.map(span => span.sessionId))];
    const members = sessionIds.map(sid => byId.get(sid));
    const transcribed = members.every(s => s.userEdited || (Array.isArray(s.segments) && s.segments.length > 0) || s.autoTranscription?.state === 'done');
    const first = group.spans[0];
    const single = members.length === 1 ? members[0] : null;
    const title = (group.approximate && single && single.source === 'import' && single.title) || deriveTitle(lines) || (group.approximate && single?.title) || 'Untitled conversation';
    const duration = group.spans.reduce((total, span) => total + span.duration, 0);
    const conversation = {
      id: `c_${first.sessionId}_${Math.round(first.offset * 1000)}`,
      start: group.start,
      end: group.end,
      duration,
      approximate: group.approximate,
      title,
      transcribed,
      spans: group.spans.map(({ sessionId, offset, duration, start }) => ({ sessionId, offset, duration, start })),
      lines,
    };
    // A short clip with no speech: the day view folds runs of these into one row.
    // Only once transcribed: a queued or failed clip is not known to be silent.
    if (duration < BRIEF_SECONDS && !lines.length && transcribed) conversation.brief = true;
    // No speech at all (any length): background noise the speech model either
    // left empty or "heard" as its usual stock phrases. Captures hides these.
    // A quiet stretch split out of a part stays no-speech even when a line elsewhere in that part was edited.
    if (group.quiet) conversation.quiet = true;
    if (transcribed && (group.quiet || !members.some(s => s.userEdited)) && noSpeech(lines)) conversation.noSpeech = true;
    return conversation;
  }).sort((a, b) => b.start - a.start);
}

module.exports = { noSpeech, recordedTimes, wallTime, buildConversations, gapMinutes, deriveTitle, compareKeep, GAP_CHOICES, DEFAULT_GAP_MINUTES };
