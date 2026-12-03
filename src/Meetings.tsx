import { useEffect, useMemo, useState } from 'react';
import { CalendarClock, CircleAlert, Clock3, ExternalLink, LoaderCircle, MapPin, Mic, Plus, RefreshCw, Users } from 'lucide-react';
import { accountTone, calendarName, captureFor, dateOf, dayKey, lengthOf, timeOf } from './calendarShared';
import type { CalendarEvent, CalendarState, CaptureLite, Request } from './calendarShared';
import { QuickView } from './Calendar';
import { EventEditor } from './EventEditor';
import './calendar.css';

const DAY = 24 * 3600 * 1000;

export function MeetingsPage({ calendar, captures, request, focus, onOpenCapture, onAsk, onSettings }: {
  calendar: CalendarState | null | undefined; captures: CaptureLite[]; request: Request; focus: { eventId: string; nonce: number } | null;
  onOpenCapture: (c: CaptureLite) => void; onAsk: (c: CaptureLite) => void; onSettings: () => void;
}) {
  const [busy, setBusy] = useState(''), [error, setError] = useState('');
  const [quickId, setQuickId] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ event: CalendarEvent | null } | null>(null);
  const [showPast, setShowPast] = useState(false);
  const now = Date.now();
  const events = (calendar?.events || []).filter(e => !e.allDay);
  const upcoming = useMemo(() => events.filter(e => e.end >= now && e.start < now + 30 * DAY).sort((a, b) => a.start - b.start), [events, now]);
  const past = useMemo(() => events.filter(e => e.end < now && e.start > now - 14 * DAY).sort((a, b) => b.start - a.start), [events, now]);
  useEffect(() => { if (!focus) return; if (past.some(e => e.id === focus.eventId)) setShowPast(true); requestAnimationFrame(() => document.getElementById(`meeting-${focus.eventId}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' })); }, [focus]); // eslint-disable-line react-hooks/exhaustive-deps
  const run = async (key: string, method: string, args: Record<string, unknown> = {}) => { setBusy(key); setError(''); try { await request(method, args); } catch (e) { setError(e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : 'That did not work.'); } finally { setBusy(''); } };
  const quick = quickId ? events.find(e => e.id === quickId) || null : null;
  const providers = calendar?.providers, accounts = calendar?.accounts || [];

  const row = (e: CalendarEvent, isPast: boolean) => {
    const recorded = captureFor(e, captures), live = now >= e.start && now < e.end;
    return <article key={e.id} id={`meeting-${e.id}`} className={`meeting-row${focus?.eventId === e.id ? ' focused' : ''}${live ? ' live' : ''}`}>
      <div className="meeting-when"><strong>{timeOf(e.start)}</strong><span>{lengthOf((e.end - e.start) / 1000)}</span></div>
      <div className="meeting-body">
        <button className="meeting-title" onClick={() => setQuickId(e.id)}>{e.title}</button>
        <div className="meeting-meta">
          <span className={`source-pill ${accountTone(e.accountId, accounts)}`} title={calendarName(e, accounts)}>{calendarName(e, accounts)}</span>
          {!!e.alsoIn?.length && <span className="source-pill also" title={`Also in ${e.alsoIn.map(x => calendarName(x, accounts)).join(', ')}`}>+{e.alsoIn.length} {e.alsoIn.length === 1 ? 'calendar' : 'calendars'}</span>}
          {live && <span className="source-pill live">Now</span>}
          {e.location && <span><MapPin size={12} /> {e.location}</span>}
          {e.joinUrl && <button className="text-link" onClick={() => void run(e.id, 'openMeetingLink', { url: e.joinUrl })}><ExternalLink size={12} /> Join</button>}
          {!!e.attendees.length && <span><Users size={12} /> {e.attendees.length}</span>}
        </div>
        {recorded && <p className="meeting-recorded"><CalendarClock size={13} /> Recorded: <button className="text-link" onClick={() => onOpenCapture(recorded)}>{recorded.title}</button> · {lengthOf(recorded.duration)}</p>}
      </div>
      {!isPast ? <label className={`meeting-auto${e.autoRecord ? ' on' : ''}`} title="Start Record this PC 1 minute before this meeting and stop 2 minutes after it ends">
        <input type="checkbox" checked={e.autoRecord} disabled={busy === e.id} onChange={x => void run(e.id, 'calendarSetAutoRecord', { id: e.id, on: x.target.checked })} /><Mic size={14} /> Auto-record
      </label> : <span className="meeting-auto past">{e.recordingStarted ? 'Auto-recorded' : ''}</span>}
    </article>;
  };
  const grouped = (list: CalendarEvent[], isPast: boolean) => {
    const days: { day: string; items: CalendarEvent[] }[] = [];
    for (const e of list) { const d = dayKey(e.start); let g = days.find(x => x.day === d); if (!g) days.push(g = { day: d, items: [] }); g.items.push(e); }
    return days.map(g => <section key={g.day} className="meeting-day"><h3>{dateOf(new Date(g.day + 'T12:00:00').getTime())}</h3>{g.items.map(e => row(e, isPast))}</section>);
  };

  return <div className="meetings-page">
    <div className="meetings-head">
      <div><h1>Meetings</h1><p>Your calendar meetings, ready to record. Auto-record starts <strong>Record this PC</strong> (the PC's audio{calendar?.microphone !== false ? ' and your microphone' : ''}) 1 minute before a meeting and stops it 2 minutes after the end. Your pendant keeps recording as usual.</p></div>
      <div className="button-row">{!!calendar?.accounts.length && <button className="button compact subtle" disabled={calendar.syncing} onClick={() => void run('sync', 'calendarSyncNow')}>{calendar.syncing ? <LoaderCircle size={14} className="spin" /> : <RefreshCw size={14} />} Sync calendars</button>}<button className="button compact primary" onClick={() => setEditing({ event: null })}><Plus size={15} /> New meeting</button></div>
    </div>
    <div className="surface meetings-settings">
      <label className="switch-row"><span><strong>Auto-record all meetings</strong><small>{calendar?.autoRecordAll ? 'On: every future meeting is queued to record at the right time. Untick a meeting below to skip it.' : 'Off: only the meetings you tick below are recorded.'}</small></span>
        <span className="switch"><input type="checkbox" checked={!!calendar?.autoRecordAll} disabled={busy === 'all'} onChange={e => { if (e.target.checked && !window.confirm('Auto-record all meetings?\n\nEvery future meeting in your calendar will be queued: Record this PC starts 1 minute before each one and stops 2 minutes after it ends. Tell people on your calls that they are being recorded.')) return; void run('all', 'calendarSetAutoRecordAll', { on: e.target.checked }); }} /><span className="switch-track" /></span></label>
      <label className="check-row"><input type="checkbox" checked={calendar?.microphone !== false} disabled={busy === 'mic'} onChange={e => void run('mic', 'calendarSetAutoRecordAll', { microphone: e.target.checked })} /> Include my microphone in auto-recordings</label>
      {calendar?.autoRecordAll && <p className="inline-note"><CircleAlert size={14} /> Recording laws differ by place, and many require everyone's consent. UnWind must be open (it can be minimized) for auto-record to start.</p>}
      {!calendar?.accounts.length && <p className="inline-note"><Clock3 size={14} /> {providers && (providers.google.configured || providers.microsoft.configured) ? <>Connect your Google or Outlook calendar in <button className="text-link" onClick={onSettings}>Settings → Calendars</button> to see your meetings here, or add meetings with <strong>New meeting</strong>.</> : <>Google and Outlook calendar sync is being set up for this version. Until then, add meetings with <strong>New meeting</strong>.</>}</p>}
    </div>
    {error && <p className="field-error" role="alert">{error}</p>}
    <h2 className="meetings-section">Upcoming</h2>
    {upcoming.length ? grouped(upcoming, false) : <p className="muted">No meetings in the next 30 days.</p>}
    <button className="text-button meetings-past-toggle" onClick={() => setShowPast(v => !v)}>{showPast ? 'Hide' : 'Show'} the last 14 days ({past.length})</button>
    {showPast && grouped(past, true)}
    {quick && <QuickView item={{ kind: 'event', at: quick.start, event: quick }} accounts={accounts} captures={captures} request={request} onClose={() => setQuickId(null)} onOpenCapture={onOpenCapture} onAsk={onAsk} onEdit={e => setEditing({ event: e })} />}
    {editing && <EventEditor event={editing.event} accounts={calendar?.accounts || []} onClose={() => setEditing(null)}
      onSave={async (event, accountId) => { if (editing.event) await request('calendarUpdate', { id: editing.event.id, event }); else await request('calendarCreate', { event, ...(accountId ? { accountId } : {}) }); }} />}
  </div>;
}
