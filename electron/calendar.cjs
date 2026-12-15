'use strict';
// Calendar and meetings (laundry list 9-12). One store in the encrypted library:
//   library.calendar = {
//     events: [{id, source: 'local'|'google'|'microsoft', accountId, remoteId,
//               title, start, end (ms), allDay, location, joinUrl, description,
//               attendees: [string], guests: [{email, name, response, self, organizer}] (synced
//               events; absent until a sync read them), organizer: boolean, updatedAt, pending: 'create'|'update'|'delete'|null, deleted}],
//     accounts: [{id, provider, email, connectedAt, tokens, lastSync, error}],
//     autoRecordAll: false,             // "Auto-record all meetings"
//     autoRecord: {[eventId]: boolean}, // a meeting's own choice beats autoRecordAll
//     microphone: true,                 // auto-recordings include the microphone
//     started: {[eventId]: ms}          // auto-recordings already started (never twice)
//   }
// Events from a connected calendar are kept in step by calendar_sync.cjs; local
// edits to them are queued (pending) and pushed on the next sync (two-way).
// Pure functions over the library object, plus the auto-record schedule.
const crypto = require('node:crypto');

const LEAD_MS = 60 * 1000;          // auto-record starts 1 minute before a meeting
const TAIL_MS = 2 * 60 * 1000;      // and stops 2 minutes after it ends
const MAX_EVENTS = 5000, MAX_TITLE = 300, MAX_TEXT = 4000, MAX_MEETING_MS = 12 * 3600 * 1000;

function ensure(library) {
  const c = library.calendar && typeof library.calendar === 'object' ? library.calendar : (library.calendar = {});
  if (!Array.isArray(c.events)) c.events = [];
  if (!Array.isArray(c.accounts)) c.accounts = [];
  if (typeof c.autoRecordAll !== 'boolean') c.autoRecordAll = false;
  if (!c.autoRecord || typeof c.autoRecord !== 'object' || Array.isArray(c.autoRecord)) c.autoRecord = {};
  if (typeof c.microphone !== 'boolean') c.microphone = true;
  if (!c.started || typeof c.started !== 'object' || Array.isArray(c.started)) c.started = {};
  return c;
}

const text = (v, max, field) => { if (v === undefined || v === null) return ''; if (typeof v !== 'string') throw new Error(`Invalid ${field}.`); return v.replace(/\s+$/g, '').slice(0, max); };
function validTimes(start, end, allDay) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start) throw new Error('A meeting needs a start before its end.');
  if (!allDay && end - start > MAX_MEETING_MS) throw new Error('A meeting can be at most 12 hours long.');
}
// Guests: email addresses (a string or {email, name}), checked and de-duplicated. Your own entry and
// the replies already known are kept from `before`, so a list sent back whole loses no one.
const EMAIL = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/;
function cleanGuests(list, before = []) {
  if (!Array.isArray(list)) throw new Error('Invalid guests.');
  const known = new Map(before.map(g => [g.email, g]));
  const out = before.filter(g => g.self), seen = new Set(out.map(g => g.email));
  for (const item of list.slice(0, 100)) {
    const raw = typeof item === 'string' ? item : item && typeof item === 'object' ? item.email : null;
    if (typeof raw !== 'string') throw new Error('Invalid guests.');
    const email = raw.trim().toLowerCase();
    if (!email) continue;
    if (email.length > 254 || !EMAIL.test(email)) throw new Error(`"${raw.trim().slice(0, 80)}" is not an email address.`);
    if (seen.has(email)) continue;
    seen.add(email);
    const was = known.get(email);
    out.push(was ? { ...was } : { email, name: typeof item === 'object' && typeof item.name === 'string' ? item.name.slice(0, 200) : '', response: 'none', self: false, organizer: false });
  }
  return out;
}
function cleanEvent(input) {
  if (!input || typeof input !== 'object') throw new Error('Invalid meeting.');
  const title = text(input.title, MAX_TITLE, 'title').trim();
  if (!title) throw new Error('Give the meeting a title.');
  const allDay = input.allDay === true;
  validTimes(input.start, input.end, allDay);
  const attendees = Array.isArray(input.attendees) ? input.attendees.filter(a => typeof a === 'string' && a.trim()).map(a => a.trim().slice(0, 200)).slice(0, 200) : [];
  const joinUrl = text(input.joinUrl, 2000, 'meeting link').trim();
  if (joinUrl && !/^https:\/\//i.test(joinUrl)) throw new Error('A meeting link must start with https://');
  return { title, start: input.start, end: input.end, allDay, location: text(input.location, 500, 'location').trim(), joinUrl, description: text(input.description, MAX_TEXT, 'description'), attendees };
}

// Events the app shows: not deleted, overlapping [from, to).
function eventsBetween(library, from, to) {
  return ensure(library).events.filter(e => !e.deleted && e.end > from && e.start < to).sort((a, b) => a.start - b.start);
}

function createEvent(library, input, { now = Date.now(), accountId = null } = {}) {
  const c = ensure(library);
  if (c.events.length >= MAX_EVENTS) throw new Error('The calendar is full.');
  const account = accountId ? c.accounts.find(a => a.id === accountId) : null;
  if (accountId && !account) throw new Error('That calendar account is not connected.');
  const source = account ? account.provider : 'local';
  const guests = input && input.guests !== undefined && (Array.isArray(input.guests) ? input.guests.length : true) ? guestsFor({ source, pending: 'create' }, input) : undefined;
  const event = { id: 'ev_' + crypto.randomBytes(8).toString('hex'), source, accountId: account ? account.id : null, remoteId: null, ...cleanEvent(input), ...(account ? { guests: [], organizer: true } : {}), ...withGuests(null, guests), updatedAt: now, pending: account ? 'create' : null, deleted: false };
  c.events.push(event);
  return event;
}

// The guest list an edit asks for, or undefined to leave it as it is.
function guestsFor(event, input) {
  if (!input || input.guests === undefined) return undefined;
  if (event.source === 'local') throw new Error('Invitations need a Google or Outlook calendar.');
  if (event.organizer === false) throw new Error('Only the organizer can change who is invited.');
  if (event.source && event.pending !== 'create' && !Array.isArray(event.guests)) throw new Error('Sync this calendar once before changing who is invited.');
  return cleanGuests(input.guests, Array.isArray(event.guests) ? event.guests : []);
}
const withGuests = (event, guests) => (guests ? { guests, attendees: guests.map(g => g.name || g.email) } : {});

function updateEvent(library, id, input, { now = Date.now() } = {}) {
  const c = ensure(library), event = c.events.find(e => e.id === id && !e.deleted);
  if (!event) throw new Error('That meeting no longer exists.');
  const guests = guestsFor(event, input);
  const { guests: _g, ...rest } = input || {};
  Object.assign(event, cleanEvent({ ...event, ...rest }), withGuests(event, guests), { updatedAt: now });
  if (event.source !== 'local' && event.pending !== 'create') event.pending = 'update';
  return event;
}

function deleteEvent(library, id, { now = Date.now() } = {}) {
  const c = ensure(library), event = c.events.find(e => e.id === id && !e.deleted);
  if (!event) throw new Error('That meeting no longer exists.');
  if (event.source === 'local' || event.pending === 'create') c.events = c.events.filter(e => e.id !== id);
  else Object.assign(event, { deleted: true, pending: 'delete', updatedAt: now });
  delete c.autoRecord[id];
  return { deleted: id };
}

// The same meeting in more than one connected calendar (an invite that reached two
// accounts) is one meeting: same join link and start, or, between two different
// accounts, the same title, start and end. The copy from the first connected
// account leads; the others are listed as alsoIn and never recorded twice.
function meetingKey(e) {
  if (e.allDay) return null;
  const url = String(e.joinUrl || '').trim().replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase();
  return url ? `link|${url}|${e.start}` : null;
}
const titleKey = e => e.allDay || e.source === 'local' ? null : `title|${String(e.title || '').trim().toLowerCase()}|${e.start}|${e.end}`;
function meetingGroups(c) {
  const order = id => { const i = c.accounts.findIndex(a => a.id === id); return i < 0 ? c.accounts.length : i; };
  const live = c.events.filter(e => !e.deleted).sort((a, b) => order(a.accountId) - order(b.accountId));
  const byKey = new Map(), lead = new Map(), copies = new Map();
  for (const e of live) {
    let first = null;
    const link = meetingKey(e), title = titleKey(e);
    if (link && byKey.has(link)) first = byKey.get(link);
    else if (title && byKey.has(title) && byKey.get(title).accountId !== e.accountId) first = byKey.get(title);
    // Never merge two events of one account: those are two meetings.
    if (first && copies.get(first.id).some(x => x.accountId === e.accountId)) first = null;
    if (first) { lead.set(e.id, first.id); copies.get(first.id).push(e); continue; }
    lead.set(e.id, e.id); copies.set(e.id, [e]);
    if (link && !byKey.has(link)) byKey.set(link, e);
    if (title && !byKey.has(title)) byKey.set(title, e);
  }
  return { lead, copies };
}
// A meeting's own choice (on any of its copies, the lead first) beats Auto-record all.
function wantsRecording(c, event, groups) {
  if (event.allDay) return false;
  for (const e of groups?.copies.get(event.id) || [event]) if (typeof c.autoRecord[e.id] === 'boolean') return c.autoRecord[e.id];
  return c.autoRecordAll;
}
const startedAny = (c, event, groups) => (groups?.copies.get(event.id) || [event]).some(e => c.started[e.id]);

function setAutoRecord(library, id, on) {
  const c = ensure(library);
  if (!c.events.some(e => e.id === id && !e.deleted)) throw new Error('That meeting no longer exists.');
  if (typeof on !== 'boolean') throw new Error('Invalid auto-record choice.');
  const g = meetingGroups(c), lead = g.lead.get(id) || id;
  for (const e of g.copies.get(lead) || [{ id }]) c.autoRecord[e.id] = on;
  return on;
}

// The meeting to start recording now: wanted, not all-day, not started before,
// and now within [start - 1 min, end). The earliest such meeting wins.
function dueToStart(library, now) {
  const c = ensure(library);
  const g = meetingGroups(c);
  return c.events.filter(e => !e.deleted && g.lead.get(e.id) === e.id && wantsRecording(c, e, g) && !startedAny(c, e, g) && now >= e.start - LEAD_MS && now < e.end).sort((a, b) => a.start - b.start)[0] || null;
}
// An auto-recording for this meeting should stop now (2 minutes after it ends, or it was deleted).
function dueToStop(library, eventId, now) {
  const c = ensure(library), e = c.events.find(x => x.id === eventId);
  return !e || e.deleted || now >= e.end + TAIL_MS;
}
function markStarted(library, eventId, now) {
  const c = ensure(library), g = meetingGroups(c);
  for (const e of g.copies.get(g.lead.get(eventId) || eventId) || [{ id: eventId }]) c.started[e.id] = now;  // every copy: never recorded twice
  // Keep only recent marks (older meetings can never start again anyway).
  for (const [id, at] of Object.entries(c.started)) if (now - at > 14 * 24 * 3600 * 1000) delete c.started[id];
}

// A newly signed-in account. The same account again (provider and email) keeps its
// id and events and takes the new sign-in, so its events are never duplicated.
function addAccount(library, account) {
  const c = ensure(library), email = String(account.email || '').toLowerCase();
  const same = email && c.accounts.find(a => a.provider === account.provider && String(a.email || '').toLowerCase() === email);
  if (same) { Object.assign(same, { tokens: account.tokens, error: '' }); return same; }
  c.accounts.push(account); return account;
}

// What the renderer shows (no tokens).
function snapshot(library, { now = Date.now() } = {}) {
  const c = ensure(library), g = meetingGroups(c);
  return {
    autoRecordAll: c.autoRecordAll, microphone: c.microphone,
    accounts: c.accounts.map(a => ({ id: a.id, provider: a.provider, email: a.email || '', connectedAt: a.connectedAt || null, lastSync: a.lastSync || null, error: a.error || '' })),
    events: c.events.filter(e => !e.deleted && g.lead.get(e.id) === e.id && e.end > now - 120 * 24 * 3600 * 1000).map(e => {
      const choice = (g.copies.get(e.id) || [e]).map(x => c.autoRecord[x.id]).find(v => typeof v === 'boolean');
      return { ...e, autoRecord: wantsRecording(c, e, g), autoRecordChoice: typeof choice === 'boolean' ? choice : null, recordingStarted: startedAny(c, e, g), alsoIn: (g.copies.get(e.id) || []).slice(1).map(x => ({ id: x.id, accountId: x.accountId, source: x.source })) };
    }),
  };
}

module.exports = { LEAD_MS, TAIL_MS, ensure, addAccount, cleanEvent, eventsBetween, createEvent, updateEvent, deleteEvent, setAutoRecord, wantsRecording, meetingGroups, dueToStart, dueToStop, markStarted, snapshot };
