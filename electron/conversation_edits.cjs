'use strict';
// Lifelog editing. Conversations are derived, never stored (conversations.cjs),
// so edits go where they survive a rebuild:
//  - a transcript line (text, speaker, deletion) is written to the part session
//    that holds it, with the same revision history and userEdited protection a
//    Library edit gets: automatic transcription, re-transcription and AI never
//    replace it;
//  - the title, summary and section headings of a pendant conversation are kept
//    in library.conversationEdits, keyed by the conversation id (its first part
//    and offset), and applied after AI results, so AI titling never overrides them;
//  - imported Limitless conversations are edited through HistoryStore's overlay
//    (history.cjs), which survives re-importing the same export.

const MAX_TITLE = 300, MAX_SUMMARY = 20000, MAX_SPEAKER = 60, MAX_TEXT = 100000, MAX_LINE_EDITS = 20000;

function cleanText(value, max, label) {
  if (typeof value !== 'string' || value.length > max) throw new Error(`${label} must be text up to ${max} characters.`);
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim();
}
function cleanSpeaker(value) {
  if (value === undefined || value === null) return undefined;
  return cleanText(value, MAX_SPEAKER, 'A speaker name').replace(/\s+/g, ' ');
}
function cleanTitle(value) {
  const t = cleanText(value, MAX_TITLE, 'The title').replace(/\s+/g, ' ');
  if (!t) throw new Error('Use a title between 1 and 300 characters.');
  return t;
}

// Validates an edit request from the window. Returns { title?, summary?, sections?, lines }.
function parseEdit(args) {
  if (!args || typeof args !== 'object') throw new Error('Invalid edit.');
  const out = { lines: [] };
  if (args.title !== undefined) out.title = cleanTitle(args.title);
  if (args.summary !== undefined) out.summary = cleanText(args.summary, MAX_SUMMARY, 'The summary');
  if (args.sections !== undefined) {
    if (!Array.isArray(args.sections) || args.sections.length > 2000) throw new Error('Invalid section headings.');
    out.sections = args.sections.map(s => ({ ref: s?.ref, title: cleanText(s?.title ?? '', MAX_TITLE, 'A section heading').replace(/\s+/g, ' ') }));
  }
  if (args.lines !== undefined) {
    if (!Array.isArray(args.lines) || args.lines.length > MAX_LINE_EDITS) throw new Error('Invalid line edits.');
    out.lines = args.lines.map(l => {
      if (!l || typeof l !== 'object') throw new Error('Invalid line edit.');
      const edit = { ref: l.ref };
      if (l.deleted === true) edit.deleted = true;
      else {
        if (l.text !== undefined) { edit.text = cleanText(l.text, MAX_TEXT, 'A transcript line'); if (!edit.text) edit.deleted = true; }
        if (l.speaker !== undefined) edit.speaker = cleanSpeaker(l.speaker);
      }
      return edit;
    });
  }
  return out;
}

// A pendant line is identified by its part session and its segment start.
const lineKey = (sessionId, offset) => `${sessionId}@${Math.round(Number(offset) * 1000)}`;
function pendantRef(ref) {
  if (!ref || typeof ref.sessionId !== 'string' || !Number.isFinite(ref.offset)) throw new Error('This line can no longer be found. Reopen Captures and try again.');
  return { sessionId: ref.sessionId, offset: ref.offset };
}

// Applies stored title/summary/section edits to built (and AI-annotated) conversations.
function applyEdits(conversations, edits, sessions = []) {
  const byId = new Map((sessions || []).map(s => [s.id, s]));
  const store = edits && typeof edits === 'object' ? edits : {};
  const byConversation = new Map(conversations.map(c => [c.id, c]));
  // An override whose conversation id no longer exists (regrouped after a gap
  // setting change, or a part split at a quiet stretch) follows the earliest
  // conversation with speech that still contains its first part: one, never several.
  const orphans = Object.entries(store).filter(([id]) => !byConversation.has(id));
  const adopted = new Map();
  for (const [, v] of orphans) {
    if (!v) continue;
    const home = conversations.filter(c => !c.quiet && !store[c.id] && !adopted.has(c) && c.spans.some(s => s.sessionId === v.firstSessionId)).sort((a, b) => a.start - b.start)[0];
    if (home) adopted.set(home, v);
  }
  for (const c of conversations) {
    const e = store[c.id] || adopted.get(c);
    const members = [...new Set(c.spans.map(s => s.sessionId))].map(sid => byId.get(sid)).filter(Boolean);
    // A quiet stretch cut out of an edited part stays hidden: the edit was to the talk around it.
    if (!c.quiet && members.some(s => s.userEdited === true || s.titleEdited === true)) c.edited = true;
    if (!e) continue;
    if (typeof e.title === 'string' && e.title) c.title = e.title;
    if (typeof e.summary === 'string') c.summary = e.summary || undefined;
    if (e.sections && typeof e.sections === 'object') {
      c.lines = c.lines.map(line => {
        const k = lineKey(line.sessionId, line.offset);
        if (!Object.hasOwn(e.sections, k)) return line;
        const next = { ...line };
        if (e.sections[k]) next.section = e.sections[k]; else delete next.section;
        return next;
      });
    }
    c.edited = true;
  }
  return conversations;
}

// Writes an edit of a built pendant conversation. Returns an undo record.
// helpers: { getSession(sid), segments(list) (validator), persist() , busy(sid) }
function editPendantConversation(library, conversation, edit, helpers) {
  const now = new Date().toISOString();
  if (!library.conversationEdits || typeof library.conversationEdits !== 'object') library.conversationEdits = {};
  const undo = { kind: 'pendant', conversationId: conversation.id, override: structuredClone(library.conversationEdits[conversation.id] ?? null), sessions: [] };
  // Group line edits by part session.
  const bySession = new Map();
  for (const l of edit.lines) {
    const ref = pendantRef(l.ref);
    if (!conversation.spans.some(s => s.sessionId === ref.sessionId)) throw new Error('This line does not belong to this conversation.');
    if (!bySession.has(ref.sessionId)) bySession.set(ref.sessionId, []);
    bySession.get(ref.sessionId).push({ ...l, ref });
  }
  const prepared = [];
  for (const [sid, list] of bySession) {
    if (helpers.busy(sid)) throw new Error('Cancel transcription of this recording before editing it.');
    const s = helpers.getSession(sid);
    const segs = structuredClone(Array.isArray(s.segments) ? s.segments : []);
    for (const l of list) {
      const i = segs.findIndex(g => g && Number.isFinite(g.start) && Math.abs(g.start - l.ref.offset) < 0.0005);
      if (i < 0) throw new Error('A line changed since Captures was opened. Reopen it and try again.');
      if (l.deleted) { segs[i] = null; continue; }
      if (l.text !== undefined) segs[i].text = l.text;
      if (l.speaker !== undefined) { if (l.speaker) segs[i].speaker = l.speaker; else delete segs[i].speaker; }
    }
    prepared.push([s, helpers.segments(segs.filter(Boolean))]);
  }
  // Title, summary and headings: the conversation-level override.
  let override = library.conversationEdits[conversation.id] ? { ...library.conversationEdits[conversation.id] } : null;
  const touch = () => { override = override || { firstSessionId: conversation.spans[0]?.sessionId || '' }; };
  if (edit.title !== undefined) { touch(); override.title = edit.title; }
  if (edit.summary !== undefined) { touch(); override.summary = edit.summary; }
  if (edit.sections) {
    for (const s of edit.sections) {
      const ref = pendantRef(s.ref);
      touch(); override.sections = { ...(override.sections || {}) };
      override.sections[lineKey(ref.sessionId, ref.offset)] = s.title;
    }
  }
  // Commit only after every line edit validated.
  for (const [s, validated] of prepared) {
    undo.sessions.push({ sessionId: s.id, segments: structuredClone(s.segments), userEdited: s.userEdited === true, editedAt: s.editedAt || null, revisionCount: (s.revisions || []).length });
    s.revisions = [...(s.revisions || []), { segments: structuredClone(s.segments), savedAt: now, userEdited: s.userEdited, source: 'lifelog' }];
    s.segments = validated; s.userEdited = true; s.editedAt = now;
    if (s.autoTranscription?.state === 'queued') { s.autoTranscription.state = 'skipped'; s.autoTranscription.reason = 'edited'; }
  }
  if (override) { override.editedAt = now; library.conversationEdits[conversation.id] = override; }
  return undo;
}

// Reverts the last Lifelog save of a pendant conversation.
function undoPendantEdit(library, undo, getSession) {
  if (!library.conversationEdits || typeof library.conversationEdits !== 'object') library.conversationEdits = {};
  if (undo.override) library.conversationEdits[undo.conversationId] = undo.override; else delete library.conversationEdits[undo.conversationId];
  for (const u of undo.sessions) {
    let s; try { s = getSession(u.sessionId); } catch { continue; }
    s.segments = u.segments; s.userEdited = u.userEdited;
    if (u.editedAt) s.editedAt = u.editedAt; else delete s.editedAt;
    if (Array.isArray(s.revisions)) s.revisions = s.revisions.slice(0, u.revisionCount);
  }
}

module.exports = { parseEdit, applyEdits, editPendantConversation, undoPendantEdit, lineKey, cleanSpeaker };
