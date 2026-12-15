'use strict';
// Two-way sync with Google Calendar and Microsoft 365 / Outlook (laundry list 9).
//
// Sign-in: OAuth 2.0 authorization code with PKCE in the person's own browser,
// redirected to a one-time http://127.0.0.1:<port> listener on this PC (RFC 8252,
// "loopback" for desktop apps). The app's OAuth client ids are not secrets for a
// desktop app; they come from calendar-oauth.json (see docs/CALENDAR_SETUP.md)
// and are empty until the publisher registers the app with Google and Microsoft.
// Tokens live only in the encrypted library and are never exported.
//
// Sync: push local changes first (pending create/update/delete), then pull the
// window from 60 days back to 90 days ahead and replace the account's copies.
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const WINDOW_BACK_MS = 60 * 24 * 3600 * 1000, WINDOW_AHEAD_MS = 90 * 24 * 3600 * 1000;
const SIGN_IN_TIMEOUT_MS = 5 * 60 * 1000;

const PROVIDERS = {
  google: {
    label: 'Google Calendar',
    authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    // Events on calendars the person owns: the narrowest scope that can list, create, change
    // and delete events, and enough because sync only uses the primary calendar.
    scopes: ['openid', 'email', 'https://www.googleapis.com/auth/calendar.events.owned'],
    extraAuth: { access_type: 'offline', prompt: 'consent' },
    // Google desktop clients take any loopback port and path.
    redirect: port => `http://127.0.0.1:${port}/callback`, callbackPath: '/callback',
  },
  microsoft: {
    label: 'Microsoft 365 / Outlook',
    authUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    scopes: ['openid', 'email', 'offline_access', 'User.Read', 'Calendars.ReadWrite'],
    extraAuth: { prompt: 'select_account' },
    // Exactly the registered "http://localhost" (Entra ignores only the port on loopback).
    redirect: port => `http://localhost:${port}`, callbackPath: '/',
  },
};

// {google: {clientId, clientSecret?}, microsoft: {clientId}} from the first file found.
function loadConfig(paths) {
  for (const file of paths) {
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      const out = {};
      for (const p of Object.keys(PROVIDERS)) if (value?.[p]?.clientId && typeof value[p].clientId === 'string') out[p] = { clientId: value[p].clientId, ...(typeof value[p].clientSecret === 'string' ? { clientSecret: value[p].clientSecret } : {}) };
      return out;
    } catch { /* next */ }
  }
  return {};
}

const b64url = buf => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function pkce() { const verifier = b64url(crypto.randomBytes(48)); return { verifier, challenge: b64url(crypto.createHash('sha256').update(verifier).digest()) }; }

function authorizeUrl(provider, { clientId, redirectUri, challenge, state }) {
  const p = PROVIDERS[provider];
  const q = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: p.scopes.join(' '), code_challenge: challenge, code_challenge_method: 'S256', state, ...p.extraAuth });
  return `${p.authUrl}?${q}`;
}

// One-time loopback listener on 127.0.0.1 and, on the same port, ::1 (a browser can
// send "localhost" to either): resolves with the code, or rejects on error/timeout.
function waitForCode({ state, timeoutMs = SIGN_IN_TIMEOUT_MS, onListening, callbackPath = '/callback' }) {
  return new Promise((resolve, reject) => {
    let settled = false, v6 = null;
    const closeAll = () => { server.close(); v6?.close(); };
    const handler = (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname !== callbackPath || settled || !url.searchParams.has('state')) { res.writeHead(404).end(); return; }
      settled = true;
      const done = (ok, message) => { res.writeHead(ok ? 200 : 400, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html><title>UnWind</title><body style="font-family:Segoe UI,sans-serif;padding:40px"><h2>${ok ? 'Calendar connected' : 'Calendar not connected'}</h2><p>${message}</p><p>You can close this tab and return to UnWind.</p></body>`); clearTimeout(timer); closeAll(); };
      if (url.searchParams.get('state') !== state) { done(false, 'The sign-in response did not match this request.'); reject(new Error('The sign-in response did not match this request.')); return; }
      const error = url.searchParams.get('error');
      if (error) { done(false, 'Sign-in was cancelled or refused.'); reject(new Error(error === 'access_denied' ? 'Sign-in was cancelled.' : `Sign-in failed (${error}).`)); return; }
      const code = url.searchParams.get('code');
      if (!code) { done(false, 'No authorization code was returned.'); reject(new Error('No authorization code was returned.')); return; }
      done(true, 'UnWind can now read and update your calendar.'); resolve(code);
    };
    const server = http.createServer(handler);
    const timer = setTimeout(() => { closeAll(); reject(new Error('Sign-in took too long. Try again.')); }, timeoutMs);
    timer.unref?.();
    server.on('error', e => { clearTimeout(timer); closeAll(); reject(e); });
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      v6 = http.createServer(handler);
      v6.on('error', () => { v6 = null; }); // no IPv6 loopback on this PC: 127.0.0.1 alone
      v6.listen(port, '::1');
      onListening(port);
    });
  });
}

async function tokenRequest(provider, config, params, fetchImpl = fetch) {
  const body = new URLSearchParams({ client_id: config.clientId, ...(config.clientSecret ? { client_secret: config.clientSecret } : {}), ...params });
  const r = await fetchImpl(PROVIDERS[provider].tokenUrl, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body });
  const json = await r.json().catch(() => ({}));
  if (!r.ok || !json.access_token) throw new Error(`Calendar sign-in failed: ${json.error_description || json.error || r.status}`);
  return { accessToken: json.access_token, refreshToken: json.refresh_token || params.refresh_token || '', expiresAt: Date.now() + Math.max(60, Number(json.expires_in) || 3600) * 1000 - 60000, idToken: json.id_token || '' };
}

function emailFromIdToken(idToken) {
  try { const payload = JSON.parse(Buffer.from(idToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')); return payload.email || payload.preferred_username || ''; } catch { return ''; }
}

// ----- event mapping (pure; tested) -----
const ms = v => (v ? Date.parse(v) : NaN);
const JOIN = /https:\/\/[^\s"'<>]*(meet\.google\.com|zoom\.us|teams\.microsoft\.com|teams\.live\.com|webex\.com)[^\s"'<>]*/i;

function fromGoogle(item, accountId) {
  if (!item?.id || item.status === 'cancelled') return null;
  const allDay = !!item.start?.date;
  const start = allDay ? Date.parse(item.start.date + 'T00:00:00') : ms(item.start?.dateTime), end = allDay ? Date.parse(item.end.date + 'T00:00:00') : ms(item.end?.dateTime);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  const joinUrl = item.hangoutLink || item.conferenceData?.entryPoints?.find(e => e.entryPointType === 'video')?.uri || (String(item.location || '') + ' ' + String(item.description || '')).match(JOIN)?.[0] || '';
  return { source: 'google', accountId, remoteId: item.id, title: (item.summary || '(No title)').slice(0, 300), start, end, allDay, location: String(item.location || '').slice(0, 500), joinUrl: /^https:\/\//.test(joinUrl) ? joinUrl : '', description: String(item.description || '').slice(0, 4000), attendees: (item.attendees || []).map(a => a.displayName || a.email).filter(Boolean).slice(0, 200), guests: guestsOf(item.attendees, a => ({ email: a.email, name: a.displayName, response: a.responseStatus, self: a.self, organizer: a.organizer })), organizer: item.organizer ? item.organizer.self === true : true, updatedAt: ms(item.updated) || Date.now() };
}
// Guests with their email addresses (so a guest list can be sent back whole), reply and
// whether the guest is you. `attendees` keeps the display names the views show.
const REPLIES = { accepted: 'accepted', declined: 'declined', tentative: 'tentative', tentativelyaccepted: 'tentative', needsaction: 'none', none: 'none', notresponded: 'none', organizer: 'accepted' };
function guestsOf(list, pick) {
  return (Array.isArray(list) ? list : []).map(pick).filter(g => g && typeof g.email === 'string' && g.email.includes('@')).slice(0, 200)
    .map(g => ({ email: g.email.trim().toLowerCase().slice(0, 254), name: String(g.name || '').slice(0, 200), response: REPLIES[String(g.response || '').toLowerCase()] || 'none', self: !!g.self, organizer: !!g.organizer }));
}
// The guest list as one comparable value: who is invited, not how they replied.
const guestKey = guests => (Array.isArray(guests) ? guests.map(g => g.email).sort().join(',') : null);
// The calendar date of an all-day event, from its local midnight (fromGoogle and
// fromMicrosoft store all-day events at local midnight), so it never shifts a day.
const pad2 = n => String(n).padStart(2, '0');
const localDay = t => { const d = new Date(t); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; };
// The fields a local edit can change; an update sends only those changed since the
// last sync (SYNCED), so a field the app holds only in part (an Outlook body it
// knows by its 255-character preview, a long Google description) is never rewritten.
const SYNCED = ['title', 'start', 'end', 'allDay', 'location', 'description'];
// Guests are synced too, compared by guestKey. An event last synced before guests were kept has no
// `guests` in its snapshot: its guest list is unknown, so it is never sent (an upgrade wipes no one).
const syncedFields = e => ({ ...Object.fromEntries(SYNCED.map(f => [f, e[f] ?? (f === 'allDay' ? false : '')])), ...(Array.isArray(e.guests) ? { guests: guestKey(e.guests) } : {}) });
function changedFields(e) {
  const guestsKnown = Array.isArray(e.guests);
  if (!e.synced) return new Set([...SYNCED, ...(guestsKnown && e.guests.length ? ['guests'] : [])]);
  const out = new Set(SYNCED.filter(f => (e[f] ?? (f === 'allDay' ? false : '')) !== e.synced[f]));
  if (guestsKnown && 'guests' in e.synced && guestKey(e.guests) !== e.synced.guests) out.add('guests');
  return out;
}
// Whether a change should email the guests: an event you organize with anyone else on it.
const invitesOthers = e => e.organizer !== false && Array.isArray(e.guests) && e.guests.some(g => !g.self);
const TIME = ['start', 'end', 'allDay'];
function toGoogle(e, fields = new Set([...SYNCED, 'guests'])) {
  const out = {};
  if (fields.has('title')) out.summary = e.title;
  if (fields.has('location')) out.location = e.location || '';
  if (fields.has('description')) out.description = e.description || '';
  // The whole list, yourself and everyone's reply included (Google replaces the list it is sent).
  if (fields.has('guests') && Array.isArray(e.guests)) out.attendees = e.guests.map(g => ({ email: g.email, ...(g.name ? { displayName: g.name } : {}), ...(g.response && g.response !== 'none' ? { responseStatus: g.response } : {}) }));
  if (TIME.some(f => fields.has(f))) {
    out.start = e.allDay ? { date: localDay(e.start) } : { dateTime: new Date(e.start).toISOString() };
    out.end = e.allDay ? { date: localDay(e.end) } : { dateTime: new Date(e.end).toISOString() };
  }
  return out;
}
function fromMicrosoft(item, accountId, accountEmail = '') {
  const me = String(accountEmail || '').toLowerCase(); // Outlook marks no attendee as you: match your address
  if (!item?.id || item.isCancelled) return null;
  const utc = v => (v ? Date.parse(/[zZ]|[+-]\d\d:\d\d$/.test(v) ? v : v + 'Z') : NaN);
  // All-day events are midnight to midnight on their own dates: keep the date, at local midnight.
  const day = v => (v ? Date.parse(String(v).slice(0, 10) + 'T00:00:00') : NaN);
  const start = item.isAllDay ? day(item.start?.dateTime) : utc(item.start?.dateTime), end = item.isAllDay ? day(item.end?.dateTime) : utc(item.end?.dateTime);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  const joinUrl = item.onlineMeeting?.joinUrl || item.onlineMeetingUrl || String(item.bodyPreview || '').match(JOIN)?.[0] || '';
  return { source: 'microsoft', accountId, remoteId: item.id, title: (item.subject || '(No title)').slice(0, 300), start, end, allDay: !!item.isAllDay, location: String(item.location?.displayName || '').slice(0, 500), joinUrl: /^https:\/\//.test(joinUrl) ? joinUrl : '', description: String(item.bodyPreview || '').slice(0, 4000), attendees: (item.attendees || []).map(a => a.emailAddress?.name || a.emailAddress?.address).filter(Boolean).slice(0, 200), guests: guestsOf(item.attendees, a => ({ email: a.emailAddress?.address, name: a.emailAddress?.name, response: a.status?.response, self: !!me && String(a.emailAddress?.address || '').toLowerCase() === me })), organizer: item.isOrganizer !== false, updatedAt: ms(item.lastModifiedDateTime) || Date.now() };
}
function toMicrosoft(e, fields = new Set([...SYNCED, 'guests'])) {
  const iso = t => (e.allDay ? localDay(t) + 'T00:00:00' : new Date(t).toISOString().replace(/\.\d{3}Z$/, ''));
  const out = {};
  if (fields.has('title')) out.subject = e.title;
  if (fields.has('location')) out.location = { displayName: e.location || '' };
  if (fields.has('description')) out.body = { contentType: 'text', content: e.description || '' };
  if (fields.has('guests') && Array.isArray(e.guests)) out.attendees = e.guests.filter(g => !g.self).map(g => ({ emailAddress: { address: g.email, ...(g.name ? { name: g.name } : {}) }, type: 'required' }));
  if (TIME.some(f => fields.has(f))) Object.assign(out, { isAllDay: !!e.allDay, start: { dateTime: iso(e.start), timeZone: 'UTC' }, end: { dateTime: iso(e.end), timeZone: 'UTC' } });
  return out;
}

// ----- provider API calls -----
async function api(account, method, url, body, fetchImpl = fetch) {
  const r = await fetchImpl(url, { method, headers: { authorization: `Bearer ${account.tokens.accessToken}`, ...(body ? { 'content-type': 'application/json' } : {}), ...(account.provider === 'microsoft' ? { Prefer: 'outlook.timezone="UTC"' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  if (r.status === 204 || (method === 'DELETE' && (r.ok || r.status === 404 || r.status === 410))) return null;
  const json = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(`${PROVIDERS[account.provider].label}: ${json.error?.message || json.error_description || r.status}`), { status: r.status });
  return json;
}
async function listRemote(account, from, to, fetchImpl) {
  const items = [];
  if (account.provider === 'google') {
    let page = '';
    do {
      const q = new URLSearchParams({ timeMin: new Date(from).toISOString(), timeMax: new Date(to).toISOString(), singleEvents: 'true', orderBy: 'startTime', maxResults: '250', ...(page ? { pageToken: page } : {}) });
      const json = await api(account, 'GET', `https://www.googleapis.com/calendar/v3/calendars/primary/events?${q}`, null, fetchImpl);
      items.push(...(json.items || []).map(i => fromGoogle(i, account.id)).filter(Boolean)); page = json.nextPageToken || '';
    } while (page && items.length < 5000);
  } else {
    let url = `https://graph.microsoft.com/v1.0/me/calendarView?${new URLSearchParams({ startDateTime: new Date(from).toISOString(), endDateTime: new Date(to).toISOString(), $top: '250' })}`;
    while (url && items.length < 5000) { const json = await api(account, 'GET', url, null, fetchImpl); items.push(...(json.value || []).map(i => fromMicrosoft(i, account.id, account.email)).filter(Boolean)); url = json['@odata.nextLink'] || ''; }
  }
  return items;
}
const eventsUrl = provider => (provider === 'google' ? 'https://www.googleapis.com/calendar/v3/calendars/primary/events' : 'https://graph.microsoft.com/v1.0/me/events');
// Google event id chosen by the app (base32hex, 5-1024 chars), so a create retried
// after a crash finds its first copy (409) instead of making a second one.
const googleId = id => String(id).toLowerCase().replace(/[^0-9a-v]/g, '').padEnd(5, '0');
// Returns the remote id; null for a Microsoft create the server already had (the
// pull brings that copy in).
async function pushChange(account, e, fetchImpl) {
  const base = eventsUrl(account.provider), google = account.provider === 'google';
  // Google emails guests only when asked (Outlook always does for the organizer's changes).
  const notify = google && invitesOthers(e) ? '?sendUpdates=all' : '';
  if (e.pending === 'create') {
    const fields = changedFields(e); // a new event: everything, and its guests only if it has any
    const body = google ? { ...toGoogle(e, fields), id: googleId(e.id) } : { ...toMicrosoft(e, fields), transactionId: e.id };
    try { const made = await api(account, 'POST', base + notify, body, fetchImpl); return made?.id || (google ? body.id : null); }
    catch (err) { if (err.status === 409) return google ? body.id : null; throw err; }
  }
  if (e.pending === 'update' && e.remoteId) {
    const fields = changedFields(e);
    if (fields.size) await api(account, 'PATCH', `${base}/${encodeURIComponent(e.remoteId)}${notify}`, google ? toGoogle(e, fields) : toMicrosoft(e, fields), fetchImpl);
    return e.remoteId;
  }
  if (e.pending === 'delete' && e.remoteId) { await api(account, 'DELETE', `${base}/${encodeURIComponent(e.remoteId)}${notify}`, null, fetchImpl); return e.remoteId; }
  return e.remoteId;
}

async function freshToken(account, config, fetchImpl) {
  if (account.tokens?.accessToken && Date.now() < account.tokens.expiresAt) return;
  if (!account.tokens?.refreshToken) throw new Error('Sign in to this calendar again.');
  const t = await tokenRequest(account.provider, config, { grant_type: 'refresh_token', refresh_token: account.tokens.refreshToken, ...(account.provider === 'microsoft' ? { scope: PROVIDERS.microsoft.scopes.join(' ') } : {}) }, fetchImpl);
  account.tokens = { ...account.tokens, accessToken: t.accessToken, expiresAt: t.expiresAt, refreshToken: t.refreshToken || account.tokens.refreshToken };
}

// Sync one account in place (calendar = library.calendar). Returns counts.
async function syncAccount(calendar, account, config, { now = Date.now(), fetchImpl = fetch, newId = () => 'ev_' + crypto.randomBytes(8).toString('hex') } = {}) {
  await freshToken(account, config, fetchImpl);
  let pushed = 0;
  const failed = [];
  for (const e of calendar.events.filter(x => x.accountId === account.id && x.pending)) {
    // The person can edit or delete this event while its push is on the wire: compare after.
    const kind = e.pending, stamp = e.updatedAt, sent = syncedFields(e);
    let remoteId;
    try { remoteId = await pushChange(account, e, fetchImpl); }
    catch (err) {
      if (err.status === 401) throw err; // the token: stop and ask to sign in again
      if ((err.status === 404 || err.status === 410) && kind === 'update') { calendar.events = calendar.events.filter(x => x !== e); continue; } // deleted in the calendar: that wins
      e.syncError = String(err.message || 'Could not send this change.').slice(0, 300); failed.push(e.syncError);
      continue;
    }
    pushed++;
    if (kind === 'delete') { calendar.events = calendar.events.filter(x => x !== e); continue; }
    if (!calendar.events.includes(e)) { // deleted here while its create was on the wire
      if (kind === 'create' && remoteId) await api(account, 'DELETE', `${eventsUrl(account.provider)}/${encodeURIComponent(remoteId)}`, null, fetchImpl).catch(() => {});
      continue;
    }
    if (kind === 'create' && !remoteId) { calendar.events = calendar.events.filter(x => x !== e); continue; } // Microsoft already had it: the pull brings it in
    Object.assign(e, { remoteId, synced: sent, syncError: '' });
    if (e.pending === kind && e.updatedAt === stamp) e.pending = null;
    else if (e.pending === 'create') e.pending = 'update';
  }
  const remote = await listRemote(account, now - WINDOW_BACK_MS, now + WINDOW_AHEAD_MS, fetchImpl);
  const byRemote = new Map(calendar.events.filter(e => e.accountId === account.id && e.remoteId).map(e => [e.remoteId, e]));
  const seen = new Set();
  for (const r of remote) {
    seen.add(r.remoteId);
    const local = byRemote.get(r.remoteId);
    if (local) { if (!local.pending) Object.assign(local, r, { id: local.id, pending: null, deleted: false, synced: syncedFields(r), syncError: '' }); }
    else calendar.events.push({ id: newId(), ...r, pending: null, deleted: false, synced: syncedFields(r) });
  }
  // Gone from the calendar (inside the window, nothing pending here): drop it.
  calendar.events = calendar.events.filter(e => e.accountId !== account.id || e.pending || !e.remoteId || seen.has(e.remoteId) || e.end < now - WINDOW_BACK_MS || e.start > now + WINDOW_AHEAD_MS);
  account.lastSync = now;
  account.error = failed.length ? `${failed.length} change${failed.length === 1 ? '' : 's'} could not be sent: ${failed[0]}` : '';
  return { pushed, pulled: remote.length, failed: failed.length };
}

// Sign in (opens the browser through openExternal) and return a new account.
async function connect(provider, config, { openExternal, fetchImpl = fetch }) {
  if (!PROVIDERS[provider]) throw new Error('Unknown calendar provider.');
  if (!config?.clientId) throw new Error(`${PROVIDERS[provider].label} is not set up in this version of UnWind yet.`);
  const { verifier, challenge } = pkce(), state = b64url(crypto.randomBytes(16));
  let redirectUri = '';
  const code = await waitForCode({ state, callbackPath: PROVIDERS[provider].callbackPath, onListening: port => { redirectUri = PROVIDERS[provider].redirect(port); void openExternal(authorizeUrl(provider, { clientId: config.clientId, redirectUri, challenge, state })); } });
  const t = await tokenRequest(provider, config, { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri }, fetchImpl);
  return { id: 'acct_' + crypto.randomBytes(6).toString('hex'), provider, email: emailFromIdToken(t.idToken), connectedAt: Date.now(), tokens: { accessToken: t.accessToken, refreshToken: t.refreshToken, expiresAt: t.expiresAt }, lastSync: null, error: '' };
}

function configPaths({ packaged, resourcesPath, userData }) {
  return [path.join(userData || '', 'calendar-oauth.json'), packaged ? path.join(resourcesPath || '', 'calendar-oauth.json') : path.join(__dirname, '..', 'config', 'calendar-oauth.json')];
}

module.exports = { guestKey, changedFields, invitesOthers, PROVIDERS, loadConfig, configPaths, pkce, authorizeUrl, waitForCode, tokenRequest, emailFromIdToken, fromGoogle, toGoogle, fromMicrosoft, toMicrosoft, listRemote, pushChange, syncAccount, connect, WINDOW_BACK_MS, WINDOW_AHEAD_MS };
