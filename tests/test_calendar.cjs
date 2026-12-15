'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const cal = require('../electron/calendar.cjs');
const sync = require('../electron/calendar_sync.cjs');

const T = Date.UTC(2026, 11, 2, 15, 0);
const meeting = (over = {}) => ({ title: 'Standup', start: T, end: T + 30 * 60000, ...over });

test('meetings are created, edited and deleted; bad input is refused', () => {
  const lib = {};
  const e = cal.createEvent(lib, meeting({ joinUrl: 'https://meet.google.com/abc' }), { now: T - 1e6 });
  assert.equal(e.source, 'local'); assert.equal(e.pending, null);
  cal.updateEvent(lib, e.id, { title: 'Daily standup' });
  assert.equal(lib.calendar.events[0].title, 'Daily standup');
  assert.throws(() => cal.createEvent(lib, meeting({ end: T })), /start before its end/);
  assert.throws(() => cal.createEvent(lib, meeting({ title: ' ' })), /title/);
  assert.throws(() => cal.createEvent(lib, meeting({ joinUrl: 'http://x' })), /https/);
  cal.deleteEvent(lib, e.id);
  assert.equal(lib.calendar.events.length, 0, 'a local meeting is removed outright');
});

test('auto-record: a meeting starts once, 1 minute before, and stops 2 minutes after; its own choice beats Auto-record all', () => {
  const lib = {};
  const a = cal.createEvent(lib, meeting()), b = cal.createEvent(lib, meeting({ title: 'Later', start: T + 3600e3, end: T + 5400e3 }));
  assert.equal(cal.dueToStart(lib, T - 30e3), null, 'nothing wanted yet');
  cal.setAutoRecord(lib, a.id, true);
  assert.equal(cal.dueToStart(lib, T - 61e3), null, 'not earlier than 1 minute before');
  assert.equal(cal.dueToStart(lib, T - 59e3).id, a.id);
  cal.markStarted(lib, a.id, T - 59e3);
  assert.equal(cal.dueToStart(lib, T + 60e3), null, 'never started twice');
  assert.equal(cal.dueToStop(lib, a.id, a.end + 119e3), false);
  assert.equal(cal.dueToStop(lib, a.id, a.end + 120e3), true);
  lib.calendar.autoRecordAll = true;
  assert.equal(cal.dueToStart(lib, b.start - 10e3).id, b.id, 'Auto-record all queues every meeting');
  cal.setAutoRecord(lib, b.id, false);
  assert.equal(cal.dueToStart(lib, b.start - 10e3), null, 'unticked meeting is skipped');
  assert.equal(cal.snapshot(lib, { now: T }).events.find(e => e.id === b.id).autoRecord, false);
});

test('a connected calendar event is queued for two-way sync and deleted with a pending delete', () => {
  const lib = { calendar: { accounts: [{ id: 'acct_1', provider: 'google' }] } };
  const e = cal.createEvent(lib, meeting(), { accountId: 'acct_1' });
  assert.equal(e.pending, 'create'); assert.equal(e.source, 'google');
  e.pending = null; e.remoteId = 'r1';
  cal.updateEvent(lib, e.id, { title: 'Renamed' }); assert.equal(e.pending, 'update');
  cal.deleteEvent(lib, e.id); assert.equal(e.deleted, true); assert.equal(e.pending, 'delete');
  assert.equal(cal.snapshot(lib, { now: T }).events.length, 0);
  assert.equal(JSON.stringify(cal.snapshot(lib)).includes('tokens'), false);
});

test('Google and Microsoft events map both ways', () => {
  const g = sync.fromGoogle({ id: 'g1', summary: 'Review', start: { dateTime: '2026-12-02T15:00:00Z' }, end: { dateTime: '2026-12-02T15:30:00Z' }, hangoutLink: 'https://meet.google.com/x', attendees: [{ email: 'a@b.c' }], updated: '2026-12-01T00:00:00Z' }, 'acct');
  assert.deepEqual([g.remoteId, g.title, g.start, g.end - g.start, g.joinUrl, g.attendees[0]], ['g1', 'Review', T, 1800e3, 'https://meet.google.com/x', 'a@b.c']);
  assert.equal(sync.fromGoogle({ id: 'x', status: 'cancelled' }), null);
  assert.equal(sync.toGoogle(g).start.dateTime, '2026-12-02T15:00:00.000Z');
  const m = sync.fromMicrosoft({ id: 'm1', subject: 'Plan', start: { dateTime: '2026-12-02T15:00:00.0000000', timeZone: 'UTC' }, end: { dateTime: '2026-12-02T16:00:00.0000000' }, onlineMeeting: { joinUrl: 'https://teams.microsoft.com/l/x' }, location: { displayName: 'Room 1' } }, 'acct');
  assert.deepEqual([m.start, m.end - m.start, m.joinUrl, m.location], [T, 3600e3, 'https://teams.microsoft.com/l/x', 'Room 1']);
  assert.equal(sync.toMicrosoft(m).start.dateTime, '2026-12-02T15:00:00');
});

test('sign-in uses PKCE and the loopback redirect, and refuses an unconfigured provider', async () => {
  const { verifier, challenge } = sync.pkce();
  assert.ok(verifier.length >= 43); assert.notEqual(verifier, challenge);
  const url = new URL(sync.authorizeUrl('google', { clientId: 'cid', redirectUri: 'http://127.0.0.1:5/callback', challenge, state: 's' }));
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256'); assert.equal(url.searchParams.get('access_type'), 'offline');
  // Exactly the scopes submitted to Google for verification: a wider one fails its review.
  assert.equal(url.searchParams.get('scope'), 'openid email https://www.googleapis.com/auth/calendar.events.owned');
  await assert.rejects(sync.connect('google', {}, { openExternal: () => {} }), /not set up/);
});

test('sync pushes local changes first, then mirrors the calendar without losing a pending edit', async () => {
  const calendar = { events: [
    { id: 'ev_new', accountId: 'a', source: 'google', remoteId: null, pending: 'create', title: 'New', start: T, end: T + 60e3 },
    { id: 'ev_gone', accountId: 'a', source: 'google', remoteId: 'old', pending: null, title: 'Old', start: T, end: T + 60e3 },
  ], accounts: [] };
  const account = { id: 'a', provider: 'google', tokens: { accessToken: 'x', expiresAt: Date.now() + 1e6 } };
  const calls = [];
  const fetchImpl = async (url, opts) => { calls.push([opts.method, String(url).split('?')[0]]); if (opts.method === 'POST') return { ok: true, status: 200, json: async () => ({ id: 'created1' }) }; return { ok: true, status: 200, json: async () => ({ items: [{ id: 'created1', summary: 'New', start: { dateTime: new Date(T).toISOString() }, end: { dateTime: new Date(T + 60e3).toISOString() } }, { id: 'r2', summary: 'From Google', start: { dateTime: new Date(T).toISOString() }, end: { dateTime: new Date(T + 60e3).toISOString() } }] }) }; };
  const out = await sync.syncAccount(calendar, account, { clientId: 'c' }, { now: T, fetchImpl, newId: () => 'ev_r2' });
  assert.deepEqual(calls[0], ['POST', 'https://www.googleapis.com/calendar/v3/calendars/primary/events']);
  assert.deepEqual(out, { pushed: 1, pulled: 2, failed: 0 });
  assert.deepEqual(calendar.events.map(e => [e.id, e.remoteId]).sort(), [['ev_new', 'created1'], ['ev_r2', 'r2']], 'the deleted-in-Google event is dropped');
});

// ----- a fake Google Calendar and a fake Microsoft Graph, for the sync tests below -----
function fakeProvider(provider, { remote = [], fail = {} } = {}) {
  const calls = [], store = new Map(remote.map(r => [r.id, r]));
  const res = (status, body) => ({ ok: status < 300, status, json: async () => body });
  const fetchImpl = async (url, opts) => {
    const u = new URL(url), id = decodeURIComponent(u.pathname.split('/events/')[1] || '');
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ method: opts.method, id, body, search: u.search });
    if (fail[opts.method + ' ' + id]) return res(fail[opts.method + ' ' + id], { error: { message: 'boom' } });
    if (opts.method === 'GET') return res(200, provider === 'google' ? { items: [...store.values()] } : { value: [...store.values()] });
    if (opts.method === 'POST') {
      const newId = body.id || 'srv_' + store.size;
      if (store.has(newId)) return res(409, { error: { message: 'duplicate' } });
      store.set(newId, { ...body, id: newId }); return res(200, { id: newId });
    }
    if (opts.method === 'PATCH') { if (!store.has(id)) return res(404, { error: { message: 'gone' } }); store.set(id, { ...store.get(id), ...body }); return res(200, store.get(id)); }
    if (opts.method === 'DELETE') { store.delete(id); return res(204, null); }
  };
  return { fetchImpl, calls, store };
}
const gItem = (id, over = {}) => ({ id, summary: 'Sync', start: { dateTime: new Date(T).toISOString() }, end: { dateTime: new Date(T + 30 * 60000).toISOString() }, ...over });
const mItem = (id, over = {}) => ({ id, subject: 'Sync', start: { dateTime: new Date(T).toISOString().slice(0, 19) }, end: { dateTime: new Date(T + 30 * 60000).toISOString().slice(0, 19) }, bodyPreview: 'Short preview of a much longer body', ...over });
const account = provider => ({ id: 'a', provider, tokens: { accessToken: 'x', expiresAt: Date.now() + 1e6 } });
async function pulled(provider, remote) {
  const lib = { calendar: { accounts: [account(provider)] } }; const c = cal.ensure(lib);
  const fake = fakeProvider(provider, { remote });
  await sync.syncAccount(c, c.accounts[0], { clientId: 'c' }, { now: T, fetchImpl: fake.fetchImpl });
  fake.calls.length = 0; return { lib, c, fake };
}

test('an edit sends only what changed: an Outlook body or a long Google description is never rewritten', async () => {
  for (const [provider, item, titleKey, bodyKey] of [['google', gItem('g1', { description: 'x'.repeat(6000) }), 'summary', 'description'], ['microsoft', mItem('m1'), 'subject', 'body']]) {
    const { lib, c, fake } = await pulled(provider, [item]);
    cal.updateEvent(lib, c.events[0].id, { title: 'Renamed' });
    await sync.syncAccount(c, c.accounts[0], { clientId: 'c' }, { now: T, fetchImpl: fake.fetchImpl });
    const patch = fake.calls.find(x => x.method === 'PATCH');
    assert.deepEqual(Object.keys(patch.body), [titleKey], `${provider}: only the title is sent`);
    assert.equal(patch.body[titleKey], 'Renamed'); assert.equal(bodyKey in patch.body, false);
    assert.equal(c.events[0].pending, null);
  }
});

test('an edit made while its push is on the wire stays pending and goes next time', async () => {
  const { lib, c, fake } = await pulled('google', [gItem('g1')]);
  const ev = c.events[0];
  cal.updateEvent(lib, ev.id, { title: 'First' });
  const inner = fake.fetchImpl;
  const racing = async (url, opts) => { if (opts.method === 'PATCH') cal.updateEvent(lib, ev.id, { location: 'Room 2' }, { now: T + 5 }); return inner(url, opts); };
  await sync.syncAccount(c, c.accounts[0], { clientId: 'c' }, { now: T, fetchImpl: racing });
  assert.equal(ev.pending, 'update', 'the second edit is not lost');
  assert.equal(ev.location, 'Room 2', 'the pull does not overwrite a pending edit');
  fake.calls.length = 0;
  await sync.syncAccount(c, c.accounts[0], { clientId: 'c' }, { now: T, fetchImpl: fake.fetchImpl });
  assert.deepEqual(fake.calls.find(x => x.method === 'PATCH').body, { location: 'Room 2' });
  assert.equal(fake.store.get('g1').location, 'Room 2'); assert.equal(ev.pending, null);
});

test('an event deleted in the calendar wins over a local edit; one failing change does not stop the rest', async () => {
  const { lib, c, fake } = await pulled('google', [gItem('g1'), gItem('g2', { summary: 'Two' }), gItem('g3', { summary: 'Three' })]);
  const [e1, e2, e3] = ['g1', 'g2', 'g3'].map(r => c.events.find(e => e.remoteId === r));
  fake.store.delete('g1');
  cal.updateEvent(lib, e1.id, { title: 'Edited but gone' });
  cal.updateEvent(lib, e2.id, { title: 'Will fail' });
  cal.updateEvent(lib, e3.id, { title: 'Goes through' });
  const failing = fakeProvider('google', { fail: { 'PATCH g2': 500 } });
  const both = async (url, opts) => (opts.method === 'PATCH' && url.endsWith('/g2') ? failing.fetchImpl(url, opts) : fake.fetchImpl(url, opts));
  const out = await sync.syncAccount(c, c.accounts[0], { clientId: 'c' }, { now: T, fetchImpl: both });
  assert.equal(c.events.some(e => e.id === e1.id), false, 'the remotely deleted event is dropped, not retried forever');
  assert.equal(e2.pending, 'update'); assert.match(e2.syncError, /boom/);
  assert.equal(fake.store.get('g3').summary, 'Goes through');
  assert.equal(out.failed, 1); assert.match(c.accounts[0].error, /1 change could not be sent/);
});

test('a create retried after a crash never makes a second copy (Google event id, Microsoft transactionId)', async () => {
  const lib = { calendar: { accounts: [account('google')] } }; const c = cal.ensure(lib);
  const e = cal.createEvent(lib, meeting(), { accountId: 'a' });
  const fake = fakeProvider('google');
  await sync.syncAccount(c, c.accounts[0], { clientId: 'c' }, { now: T, fetchImpl: fake.fetchImpl });
  const sentId = fake.calls.find(x => x.method === 'POST').body.id;
  assert.match(sentId, /^[0-9a-v]{5,}$/); assert.equal(e.remoteId, sentId);
  e.pending = 'create'; e.remoteId = null; // as if the app crashed before saving the result
  await sync.syncAccount(c, c.accounts[0], { clientId: 'c' }, { now: T, fetchImpl: fake.fetchImpl });
  assert.equal(fake.store.size, 1, 'Google: still one event'); assert.equal(c.events.length, 1); assert.equal(e.remoteId, sentId);

  const mlib = { calendar: { accounts: [account('microsoft')] } }; const mc = cal.ensure(mlib);
  const me = cal.createEvent(mlib, meeting(), { accountId: 'a' });
  const mfake = fakeProvider('microsoft', { remote: [mItem('existing')], fail: { 'POST ': 409 } });
  await sync.syncAccount(mc, mc.accounts[0], { clientId: 'c' }, { now: T, fetchImpl: mfake.fetchImpl });
  assert.equal(mfake.calls.find(x => x.method === 'POST').body.transactionId, me.id);
  assert.deepEqual(mc.events.map(x => x.remoteId), ['existing'], 'Microsoft: the server copy is kept, the local duplicate dropped');
});

test('an event deleted here while its create is on the wire is deleted in the calendar too', async () => {
  const lib = { calendar: { accounts: [account('google')] } }; const c = cal.ensure(lib);
  const e = cal.createEvent(lib, meeting(), { accountId: 'a' });
  const fake = fakeProvider('google');
  const racing = async (url, opts) => { const r = await fake.fetchImpl(url, opts); if (opts.method === 'POST') cal.deleteEvent(lib, e.id); return r; };
  await sync.syncAccount(c, c.accounts[0], { clientId: 'c' }, { now: T, fetchImpl: racing });
  assert.equal(fake.store.size, 0); assert.equal(c.events.length, 0);
});

test('all-day events keep their date in any time zone, both ways, both providers', () => {
  const tz = process.env.TZ;
  try {
    for (const zone of ['Asia/Tokyo', 'America/Los_Angeles', 'UTC', 'Pacific/Kiritimati']) {
      process.env.TZ = zone;
      const g = sync.fromGoogle({ id: 'g', summary: 'Holiday', start: { date: '2026-12-25' }, end: { date: '2026-12-26' } }, 'a');
      assert.deepEqual([sync.toGoogle(g).start, sync.toGoogle(g).end], [{ date: '2026-12-25' }, { date: '2026-12-26' }], zone);
      const m = sync.fromMicrosoft({ id: 'm', subject: 'Holiday', isAllDay: true, start: { dateTime: '2026-12-25T00:00:00.0000000', timeZone: 'UTC' }, end: { dateTime: '2026-12-26T00:00:00.0000000', timeZone: 'UTC' } }, 'a');
      const out = sync.toMicrosoft(m);
      assert.deepEqual([out.isAllDay, out.start.dateTime, out.end.dateTime], [true, '2026-12-25T00:00:00', '2026-12-26T00:00:00'], zone);
    }
  } finally { if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz; }
});

test('connecting the same account again keeps its events and takes the new sign-in', () => {
  const lib = { calendar: { accounts: [{ id: 'acct_1', provider: 'google', email: 'Me@Example.com', tokens: { refreshToken: 'old' }, error: 'expired' }] } };
  const kept = cal.addAccount(lib, { id: 'acct_2', provider: 'google', email: 'me@example.com', tokens: { refreshToken: 'new' } });
  assert.equal(kept.id, 'acct_1'); assert.equal(kept.tokens.refreshToken, 'new'); assert.equal(kept.error, '');
  assert.equal(lib.calendar.accounts.length, 1);
  cal.addAccount(lib, { id: 'acct_3', provider: 'microsoft', email: 'me@example.com', tokens: {} });
  assert.equal(lib.calendar.accounts.length, 2, 'another provider is another account');
});

test('sign-in round trip: each provider gets its registered redirect form, and the browser can come back on IPv4 or IPv6', async () => {
  const http = require('node:http');
  const get = (host, port, path) => new Promise((resolve, reject) => { const r = http.get({ host, port, path }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); }); r.on('error', reject); });
  const idToken = 'x.' + Buffer.from(JSON.stringify({ email: 'me@example.com' })).toString('base64url') + '.y';
  for (const [provider, form, host] of [['google', /^http:\/\/127\.0\.0\.1:\d+\/callback$/, '127.0.0.1'], ['microsoft', /^http:\/\/localhost:\d+$/, '::1'], ['microsoft', /^http:\/\/localhost:\d+$/, '127.0.0.1']]) {
    let tokenBody = null;
    const fetchImpl = async (url, opts) => { tokenBody = new URLSearchParams(String(opts.body)); return { ok: true, status: 200, json: async () => ({ access_token: 'at', refresh_token: 'rt', expires_in: 3600, id_token: idToken }) }; };
    const openExternal = async authUrl => {
      const u = new URL(authUrl), redirect = u.searchParams.get('redirect_uri');
      assert.match(redirect, form, provider);
      const port = Number(new URL(redirect).port), path = provider === 'google' ? '/callback' : '/';
      assert.equal(await get(host, port, '/favicon.ico'), 404, 'stray requests do not end the sign-in');
      assert.equal(await get(host, port, `${path}?code=abc&state=${u.searchParams.get('state')}`), 200);
    };
    const account = await sync.connect(provider, { clientId: 'cid' }, { openExternal, fetchImpl });
    assert.equal(account.email, 'me@example.com'); assert.equal(account.tokens.refreshToken, 'rt');
    assert.match(tokenBody.get('redirect_uri'), form, 'the token request repeats the same redirect');
    assert.equal(tokenBody.get('code'), 'abc');
  }
});

test('one meeting invited to three work accounts shows once, records once, and keeps two real meetings apart', () => {
  const remote = (id, accountId, over = {}) => ({ id, source: 'microsoft', accountId, remoteId: 'r' + id, title: 'Quarterly review', start: T, end: T + 3600e3, allDay: false, location: '', joinUrl: 'https://teams.microsoft.com/l/meetup-join/abc', description: '', attendees: [], pending: null, ...over });
  const lib = { calendar: { accounts: ['w1', 'w2', 'w3', 'g1'].map(id => ({ id, provider: id === 'g1' ? 'google' : 'microsoft', email: `${id}@example.com` })), events: [
    remote('c', 'w3', { joinUrl: 'https://teams.microsoft.com/l/meetup-join/ABC/' }),
    remote('a', 'w1'),
    remote('b', 'w2'),
    remote('d', 'w1', { title: 'Second meeting, same link', start: T }),          // same account: a meeting of its own
    remote('e', 'g1', { source: 'google', joinUrl: '', title: 'Lunch', start: T + 7200e3, end: T + 9000e3 }),
    remote('f', 'w2', { joinUrl: '', title: ' lunch', start: T + 7200e3, end: T + 9000e3 }), // no link: same title and times
    remote('g', 'w2', { joinUrl: '', title: 'Lunch', start: T + 7200e3, end: T + 9000e3, deleted: true }),
  ] } };
  const shown = cal.snapshot(lib, { now: T }).events;
  const review = shown.find(e => e.id === 'a');
  assert.deepEqual(review.alsoIn.map(x => x.accountId), ['w2', 'w3'], 'the first connected account leads; the copies are named');
  assert.ok(shown.some(e => e.id === 'd'), 'two events of one account are never merged');
  assert.equal(shown.find(e => e.id === 'f').alsoIn.map(x => x.id).join(), 'e', 'no link: same title and times across accounts');
  assert.deepEqual(shown.map(e => e.id).sort(), ['a', 'd', 'f']);

  cal.setAutoRecord(lib, 'c', true);                       // ticked on a copy
  assert.equal(cal.snapshot(lib, { now: T }).events.find(e => e.id === 'a').autoRecord, true, 'the choice covers every copy');
  assert.equal(cal.dueToStart(lib, T - 30e3).id, 'a', 'the lead is recorded');
  cal.markStarted(lib, 'a', T - 30e3);
  assert.equal(cal.dueToStart(lib, T), null, 'never a second recording for a copy');
  assert.equal(cal.snapshot(lib, { now: T }).events.find(e => e.id === 'a').recordingStarted, true);

  lib.calendar.events = lib.calendar.events.filter(e => e.id !== 'a');   // the lead's account drops the invite
  const after = cal.snapshot(lib, { now: T }).events.find(e => e.id === 'b' || e.alsoIn.some(x => x.id === 'b'));
  assert.equal(after.recordingStarted, true, 'a copy taking the lead does not record again');
  assert.equal(cal.dueToStart(lib, T), null);
});

// ----- invitations (owner 2026-12-14: "we don't have a way to send out an invite") -----
const me = { email: 'me@example.com', self: true, organizer: true, responseStatus: 'accepted' };
const ann = { email: 'Ann@Example.com', displayName: 'Ann', responseStatus: 'tentative' };

test('guests are kept with email, reply and who you are; organizer is known', () => {
  const g = sync.fromGoogle(gItem('g1', { attendees: [me, ann], organizer: { email: 'me@example.com', self: true } }), 'a');
  assert.deepEqual(g.guests.map(x => [x.email, x.response, x.self]), [['me@example.com', 'accepted', true], ['ann@example.com', 'tentative', false]]);
  assert.equal(g.organizer, true);
  assert.equal(sync.fromGoogle(gItem('g2', { organizer: { email: 'boss@example.com' } }), 'a').organizer, false, 'an invitation from someone else');
  const m = sync.fromMicrosoft(mItem('m1', { isOrganizer: false, attendees: [{ emailAddress: { address: 'bo@example.com', name: 'Bo' }, status: { response: 'tentativelyAccepted' } }] }), 'a');
  assert.deepEqual([m.organizer, m.guests[0].email, m.guests[0].response], [false, 'bo@example.com', 'tentative']);
});

test('a new Google meeting with guests is sent with them and Google is asked to email them', async () => {
  const lib = { calendar: { accounts: [account('google')] } }; const c = cal.ensure(lib);
  cal.createEvent(lib, meeting({ guests: ['ann@example.com', ' Bo@Example.com ', 'ann@example.com'] }), { now: T - 1e6, accountId: 'a' });
  const fake = fakeProvider('google');
  await sync.syncAccount(c, c.accounts[0], { clientId: 'c' }, { now: T, fetchImpl: fake.fetchImpl });
  const post = fake.calls.find(x => x.method === 'POST');
  assert.deepEqual(post.body.attendees.map(x => x.email), ['ann@example.com', 'bo@example.com'], 'checked, lower-cased, no duplicates');
  assert.equal(post.search, '?sendUpdates=all');
  // a meeting with no guests emails no one
  cal.createEvent(lib, meeting({ title: 'Solo' }), { now: T - 1e6, accountId: 'a' });
  await sync.syncAccount(c, c.accounts[0], { clientId: 'c' }, { now: T, fetchImpl: fake.fetchImpl });
  const solo = fake.calls.filter(x => x.method === 'POST').at(-1);
  assert.equal(solo.search, ''); assert.equal('attendees' in solo.body, false);
});

test('Outlook gets guests as attendees, without yourself, and sends the invitations itself', async () => {
  const lib = { calendar: { accounts: [account('microsoft')] } }; const c = cal.ensure(lib);
  cal.createEvent(lib, meeting({ guests: ['ann@example.com'] }), { now: T - 1e6, accountId: 'a' });
  const fake = fakeProvider('microsoft');
  await sync.syncAccount(c, c.accounts[0], { clientId: 'c' }, { now: T, fetchImpl: fake.fetchImpl });
  const post = fake.calls.find(x => x.method === 'POST');
  assert.deepEqual(post.body.attendees, [{ emailAddress: { address: 'ann@example.com' }, type: 'required' }]);
  assert.equal(post.search, '');
});

test('adding a guest sends the whole list, keeping you and every reply; other edits leave guests alone', async () => {
  const { lib, c, fake } = await pulled('google', [gItem('g1', { attendees: [me, ann], organizer: { email: 'me@example.com', self: true } })]);
  cal.updateEvent(lib, c.events[0].id, { title: 'Renamed' });
  await sync.syncAccount(c, c.accounts[0], { clientId: 'c' }, { now: T, fetchImpl: fake.fetchImpl });
  let patch = fake.calls.find(x => x.method === 'PATCH');
  assert.equal('attendees' in patch.body, false, 'a title change does not resend guests');
  assert.equal(patch.search, '?sendUpdates=all', 'guests hear about the change');
  fake.calls.length = 0;
  cal.updateEvent(lib, c.events[0].id, { guests: ['ann@example.com', 'cy@example.com'] });
  await sync.syncAccount(c, c.accounts[0], { clientId: 'c' }, { now: T, fetchImpl: fake.fetchImpl });
  patch = fake.calls.find(x => x.method === 'PATCH');
  assert.deepEqual(patch.body.attendees, [{ email: 'me@example.com', responseStatus: 'accepted' }, { email: 'ann@example.com', displayName: 'Ann', responseStatus: 'tentative' }, { email: 'cy@example.com' }]);
  assert.equal(c.events[0].pending, null);
  // removing one sends the shorter list (the fake, like Google, marks your own entry on read)
  fake.calls.length = 0;
  const asGoogle = async (url, opts) => { const r = await fake.fetchImpl(url, opts); if (opts.method !== 'GET') return r; const body = await r.json(); for (const i of body.items) for (const x of i.attendees || []) if (x.email === 'me@example.com') x.self = true; return { ...r, json: async () => body }; };
  await sync.syncAccount(c, c.accounts[0], { clientId: 'c' }, { now: T, fetchImpl: asGoogle });
  cal.updateEvent(lib, c.events[0].id, { guests: ['cy@example.com'] });
  await sync.syncAccount(c, c.accounts[0], { clientId: 'c' }, { now: T, fetchImpl: asGoogle });
  assert.deepEqual(fake.calls.find(x => x.method === 'PATCH').body.attendees.map(x => x.email), ['me@example.com', 'cy@example.com']);
});

test('an event synced before guests were kept never has its guest list sent, so an upgrade wipes no one', () => {
  const old = { title: 'Old', start: T, end: T + 1, allDay: false, location: '', description: '', synced: { title: 'Old', start: T, end: T + 1, allDay: false, location: '', description: '' } };
  assert.equal(sync.changedFields({ ...old, title: 'New' }).has('guests'), false);
  assert.equal(sync.changedFields({ ...old, guests: [] }).has('guests'), false, 'guests read later but no baseline: not sent');
  const lib = { calendar: { accounts: [account('google')], events: [{ id: 'e1', source: 'google', accountId: 'a', remoteId: 'r1', pending: null, deleted: false, attendees: ['Ann'], ...old }] } };
  assert.throws(() => cal.updateEvent(lib, 'e1', { guests: ['x@example.com'] }), /Sync this calendar once/);
});

test('guests are refused where no invitation can be sent or you are not the organizer', async () => {
  const lib = {};
  assert.throws(() => cal.createEvent(lib, meeting({ guests: ['ann@example.com'] })), /Google or Outlook/);
  assert.doesNotThrow(() => cal.createEvent(lib, meeting({ guests: [] })), 'an empty guest list on an UnWind meeting is fine');
  const withAcct = { calendar: { accounts: [account('google')] } };
  assert.throws(() => cal.createEvent(withAcct, meeting({ guests: ['not an address'] }), { accountId: 'a' }), /not an email address/);
  const { lib: l2, c } = await pulled('google', [gItem('g9', { attendees: [{ ...me, organizer: false }], organizer: { email: 'boss@example.com' } })]);
  assert.throws(() => cal.updateEvent(l2, c.events[0].id, { guests: ['x@example.com'] }), /Only the organizer/);
  assert.equal(sync.invitesOthers(c.events[0]), false, 'deleting someone else\'s invitation emails no one');
});

test('your own entry on an Outlook meeting is found by your address', () => {
  const m = sync.fromMicrosoft(mItem('m2', { attendees: [{ emailAddress: { address: 'Me@Example.com' }, status: { response: 'accepted' } }, { emailAddress: { address: 'bo@example.com' }, status: { response: 'none' } }] }), 'a', 'me@example.com');
  assert.deepEqual(m.guests.map(g => [g.email, g.self]), [['me@example.com', true], ['bo@example.com', false]]);
});
