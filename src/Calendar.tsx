import { useEffect, useMemo, useState } from 'react';
import { CalendarClock, ChevronLeft, ChevronRight, Clock3, ExternalLink, LoaderCircle, MapPin, MessageSquareText, Mic, Pencil, Plus, RefreshCw, Trash2, Users, X } from 'lucide-react';
import { accountTone, calendarName, captureFor, dateOf, dayKey, lengthOf, timeOf } from './calendarShared';
import type { CalendarAccount, CalendarEvent, CalendarState, CaptureLite, Request } from './calendarShared';
import { EventEditor } from './EventEditor';
import { DateRange, NO_RANGE, TodayButton, useStickyHead, boundedRange, inRange, rangeDays, rangeLabel } from './DateRange';
import type { Range } from './DateRange';
import './calendar.css';

const REPLY = { accepted: 'Going', declined: 'Not going', tentative: 'Maybe', none: 'No reply yet' } as const;
type Item = { kind: 'event'; at: number; event: CalendarEvent } | { kind: 'capture'; at: number; capture: CaptureLite };
type Filter = 'both' | 'calendar' | 'recordings';
type View = 'month' | 'week' | 'list';
const VIEW_KEY = 'unwind.calendarView';
const savedView = (): View => { try { const v = localStorage.getItem(VIEW_KEY); return v === 'week' || v === 'list' ? v : 'month'; } catch { return 'month'; } };
// The seven days (Sunday first) of the week holding this day.
function weekOf(day: string) { const [y, m, d] = day.split('-').map(Number), start = new Date(y, m - 1, d); start.setDate(d - start.getDay()); return Array.from({ length: 7 }, (_, i) => { const x = new Date(start); x.setDate(start.getDate() + i); return dayKey(x.getTime()); }); }
function addDays(day: string, n: number) { const [y, m, d] = day.split('-').map(Number); return dayKey(new Date(y, m - 1, d + n).getTime()); }
function daysOfMonth(month: string) { const [y, m] = month.split('-').map(Number), n = new Date(y, m, 0).getDate(); return Array.from({ length: n }, (_, i) => `${month}-${String(i + 1).padStart(2, '0')}`); }
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const monthOf = (ms: number) => dayKey(ms).slice(0, 7);
function shift(month: string, by: number) { const [y, m] = month.split('-').map(Number); const d = new Date(y, m - 1 + by, 1); return monthOf(d.getTime()); }
function weeks(month: string) {
  const [y, m] = month.split('-').map(Number), first = new Date(y, m - 1, 1), start = new Date(first); start.setDate(1 - first.getDay());
  return Array.from({ length: 6 }, (_, w) => Array.from({ length: 7 }, (_, d) => { const x = new Date(start); x.setDate(start.getDate() + w * 7 + d); return dayKey(x.getTime()); }));
}

/** Quick view of one meeting or recording, from Calendar (and Meetings). */
export function QuickView({ item, captures, request, onClose, onOpenCapture, onAsk, onMeetings, onEdit, accounts = [] }: {
  item: Item; captures: CaptureLite[]; request: Request; onClose: () => void; accounts?: CalendarAccount[];
  onOpenCapture: (c: CaptureLite) => void; onAsk: (c: CaptureLite) => void; onMeetings?: (eventId: string) => void; onEdit?: (e: CalendarEvent) => void;
}) {
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const run = async (method: string, args: Record<string, unknown>, close = false) => { setBusy(true); setError(''); try { await request(method, args); if (close) onClose(); } catch (e) { setError(e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : 'That did not work.'); } finally { setBusy(false); } };
  useEffect(() => { const key = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); }; document.addEventListener('keydown', key); return () => document.removeEventListener('keydown', key); }, [onClose]);
  const recorded = item.kind === 'event' ? captureFor(item.event, captures) : null;
  return <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
    <div className="modal quick-view" role="dialog" aria-modal="true" aria-labelledby="quick-title">
      <div className="modal-heading"><h2 id="quick-title">{item.kind === 'event' ? item.event.title : item.capture.title}</h2><button className="icon-button" aria-label="Close" onClick={onClose}><X size={20} /></button></div>
      {item.kind === 'capture' ? <>
        <p className="quick-meta"><Clock3 size={14} /> {dateOf(item.capture.start)} · {timeOf(item.capture.start)} – {timeOf(item.capture.end)} · {lengthOf(item.capture.duration)}{item.capture.imported && <span className="source-pill">Limitless</span>}</p>
        {item.capture.summary && <p>{item.capture.summary}</p>}
        <div className="modal-footer"><button className="button" onClick={() => { onAsk(item.capture); onClose(); }}><MessageSquareText size={15} /> Ask about it</button><button className="button primary" onClick={() => { onOpenCapture(item.capture); onClose(); }}>Open in Captures</button></div>
      </> : <>
        <p className="quick-meta"><Clock3 size={14} /> {dateOf(item.event.start)} · {item.event.allDay ? 'All day' : `${timeOf(item.event.start)} – ${timeOf(item.event.end)} · ${lengthOf((item.event.end - item.event.start) / 1000)}`}<span className={`source-pill ${accountTone(item.event.accountId, accounts)}`}>{calendarName(item.event, accounts)}</span>{item.event.pending && <span className="source-pill pending">Saving to calendar…</span>}</p>
        {!!item.event.alsoIn?.length && <p className="quick-meta"><CalendarClock size={14} /> Also in {item.event.alsoIn.map(x => calendarName(x, accounts)).join(', ')}</p>}
        {item.event.location && <p className="quick-meta"><MapPin size={14} /> {item.event.location}</p>}
        {item.event.joinUrl && <p className="quick-meta"><ExternalLink size={14} /> <button className="text-link" onClick={() => void run('openMeetingLink', { url: item.event.joinUrl })}>Join the meeting</button></p>}
        {item.event.guests?.some(g => !g.self) ? <ul className="quick-guests" aria-label="Guests">{item.event.guests.filter(g => !g.self).slice(0, 12).map(g => <li key={g.email}><Users size={13} /><span>{g.name || g.email}</span>{!(item.event.source === 'microsoft' && item.event.organizer === false) && <em className={`reply ${g.response}`}>{REPLY[g.response]}</em>}</li>)}{item.event.guests.filter(g => !g.self).length > 12 && <li className="muted">and {item.event.guests.filter(g => !g.self).length - 12} more</li>}</ul>
          : !!item.event.attendees.length && <p className="quick-meta"><Users size={14} /> {item.event.attendees.slice(0, 8).join(', ')}{item.event.attendees.length > 8 ? ` and ${item.event.attendees.length - 8} more` : ''}</p>}
        {item.event.description && <p className="quick-notes">{item.event.description}</p>}
        {!item.event.allDay && <label className="check-row auto-record"><input type="checkbox" checked={item.event.autoRecord} disabled={busy || item.event.end < Date.now()} onChange={e => void run('calendarSetAutoRecord', { id: item.event.id, on: e.target.checked })} /><Mic size={14} /> Auto-record this meeting on this PC (starts 1 minute before)</label>}
        {recorded && <p className="quick-meta recorded"><CalendarClock size={14} /> Recorded: <button className="text-link" onClick={() => { onOpenCapture(recorded); onClose(); }}>{recorded.title}</button></p>}
        {error && <p className="field-error" role="alert">{error}</p>}
        <div className="modal-footer">
          <button className="button danger-hover" disabled={busy} onClick={() => { if (window.confirm(`Delete “${item.event.title}”?${item.event.source !== 'local' ? ` It is also deleted from your ${calendarName(item.event, accounts)} calendar.` : ''}${item.event.organizer !== false && item.event.guests?.some(g => !g.self) ? ' Your guests are told it is cancelled.' : ''}`)) void run('calendarDelete', { id: item.event.id }, true); }}><Trash2 size={15} /> Delete</button>
          {onEdit && <button className="button" disabled={busy} onClick={() => { onEdit(item.event); onClose(); }}><Pencil size={15} /> Edit</button>}
          {onMeetings && <button className="button primary" onClick={() => { onMeetings(item.event.id); onClose(); }}>Open in Meetings</button>}
        </div>
      </>}
    </div>
  </div>;
}

export function CalendarPage({ calendar, captures, request, onOpenCapture, onAsk, onMeetings }: {
  calendar: CalendarState | null | undefined; captures: CaptureLite[]; request: Request;
  onOpenCapture: (c: CaptureLite) => void; onAsk: (c: CaptureLite) => void; onMeetings: (eventId: string) => void;
}) {
  const [anchor, setAnchor] = useState(dayKey(Date.now()));
  const headRef = useStickyHead<HTMLDivElement>();
  const [view, setViewState] = useState<View>(savedView);
  const setView = (v: View) => { setViewState(v); try { localStorage.setItem(VIEW_KEY, v); } catch { /* private mode */ } };
  const month = anchor.slice(0, 7), week = useMemo(() => weekOf(anchor), [anchor]);
  // A From / To range lists those days (an open side runs 90 days from the set one).
  const [range, setRange] = useState<Range>(NO_RANGE);
  const span = useMemo(() => boundedRange(range), [range]);
  const spanDays = useMemo(() => (span ? rangeDays(span) : []), [span]);
  // Limitless history is loaded per month; a week can span two, a range several.
  const months = useMemo(() => [...new Set(span ? spanDays.map(d => d.slice(0, 7)) : view === 'week' ? week.map(d => d.slice(0, 7)) : [month])], [span, spanDays, view, week, month]);
  const [filter, setFilter] = useState<Filter>('both');
  const [quick, setQuick] = useState<Item | null>(null);
  const [editing, setEditing] = useState<{ event: CalendarEvent | null; day?: string } | null>(null);
  const [imported, setImported] = useState<CaptureLite[]>([]);
  const [more, setMore] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    type Month = { conversations?: { id: string; title: string; start: number; end: number }[] };
    Promise.all(months.map(mo => request('getHistoryMonth', { month: mo }).catch(() => null))).then(rs => { if (active) setImported(rs.flatMap(r => ((r as Month)?.conversations || []).map(c => ({ id: c.id, title: c.title, start: c.start, end: c.end, duration: (c.end - c.start) / 1000, imported: true })))); });
    return () => { active = false; };
  }, [months.join(), request]); // eslint-disable-line react-hooks/exhaustive-deps
  const allCaptures = useMemo(() => [...captures, ...imported], [captures, imported]);
  const byDay = useMemo(() => {
    const map = new Map<string, Item[]>();
    const add = (day: string, item: Item) => { if (!map.has(day)) map.set(day, []); map.get(day)!.push(item); };
    if (filter !== 'recordings') for (const e of calendar?.events || []) add(dayKey(e.start), { kind: 'event', at: e.start, event: e });
    if (filter !== 'calendar') for (const c of allCaptures) add(dayKey(c.start), { kind: 'capture', at: c.start, capture: c });
    for (const list of map.values()) list.sort((a, b) => a.at - b.at);
    return map;
  }, [calendar, allCaptures, filter]);
  // The open quick view follows changes (auto-record ticked, edits saved); a deleted meeting closes it.
  const liveQuick: Item | null = quick?.kind === 'event' ? (e => (e ? { ...quick, event: e } : null))((calendar?.events || []).find(e => e.id === quick.event.id)) : quick;
  const today = dayKey(Date.now()), [y, m] = month.split('-').map(Number);
  const monthTitle = new Date(y, m - 1, 1).toLocaleDateString([], { month: 'long', year: 'numeric' });
  const short = (day: string, opts: Intl.DateTimeFormatOptions) => new Date(day + 'T12:00:00').toLocaleDateString([], opts);
  const title = span ? rangeLabel(range) : view === 'week' ? `${short(week[0], { month: 'short', day: 'numeric' })} – ${short(week[6], { month: week[0].slice(0, 7) === week[6].slice(0, 7) ? undefined : 'short', day: 'numeric' })}, ${week[6].slice(0, 4)}` : monthTitle;
  const step = (by: number) => setAnchor(view === 'week' ? addDays(anchor, 7 * by) : `${shift(month, by)}-01`);
  const showingToday = view === 'week' ? week.includes(today) : month === today.slice(0, 7);
  const unit = view === 'week' ? 'week' : 'month';
  // One meeting or recording as a full-width row: whole title, times and where it is from.
  const row = (item: Item, i: number) => {
    if (item.kind === 'capture') { const c = item.capture; return <button key={`c${c.id}${i}`} className={`cal-row capture${c.imported ? ' imported' : ''}`} onClick={() => setQuick(item)}><time>{timeOf(c.start)} – {timeOf(c.end)}</time><span className="cal-row-title">{c.title}</span><span className="cal-row-meta">{c.imported ? 'Limitless history · ' : 'Recording · '}{lengthOf(c.duration)}</span></button>; }
    const e = item.event, tone = accountTone(e.accountId, calendar?.accounts);
    return <button key={`e${e.id}${i}`} className={`cal-row event${e.autoRecord ? ' auto' : ''}`} onClick={() => setQuick(item)}><time>{e.allDay ? 'All day' : `${timeOf(e.start)} – ${timeOf(e.end)}`}</time><span className="cal-row-title">{tone && <i className={`acct-dot ${tone}`} aria-hidden="true" />}{e.title}</span><span className="cal-row-meta">{e.autoRecord && <><Mic size={11} /> Auto-record · </>}{calendarName(e, calendar?.accounts)}{e.alsoIn?.length ? ` +${e.alsoIn.length}` : ''}</span></button>;
  };
  const shownView: View = span ? 'list' : view;
  const listDays = shownView === 'list' ? (span ? spanDays : daysOfMonth(month)).filter(d => byDay.has(d) || (d === today && inRange(d, range))) : [];
  // Today: back to today's month or week (out of a range that leaves it out), with today's day scrolled into view.
  const goToday = () => {
    if (span && !inRange(today, span)) setRange(NO_RANGE);
    setAnchor(today);
    requestAnimationFrame(() => { const el = document.getElementById(`cal-day-${today}`); if (el && shownView !== 'month') el.scrollIntoView({ block: 'start', behavior: 'smooth' }); else window.scrollTo({ top: 0, behavior: 'smooth' }); });
  };
  const chip = (item: Item, i: number) => item.kind === 'event'
    ? <button key={`e${item.event.id}${i}`} className={`cal-chip event${item.event.autoRecord ? ' auto' : ''}`} title={`${item.event.title} · ${calendarName(item.event, calendar?.accounts)}${item.event.autoRecord ? ' · auto-record' : ''}`} onClick={() => setQuick(item)}>{accountTone(item.event.accountId, calendar?.accounts) && <i className={`acct-dot ${accountTone(item.event.accountId, calendar?.accounts)}`} aria-hidden="true" />}{!item.event.allDay && <time>{timeOf(item.event.start)}</time>}{item.event.autoRecord && <Mic size={10} />}<span>{item.event.title}</span></button>
    : <button key={`c${item.capture.id}${i}`} className={`cal-chip capture${item.capture.imported ? ' imported' : ''}`} title={`${item.capture.title} · ${lengthOf(item.capture.duration)}`} onClick={() => setQuick(item)}><time>{timeOf(item.capture.start)}</time><span>{item.capture.title}</span><em>{lengthOf(item.capture.duration)}</em></button>;
  return <div className="calendar-page">
    <div ref={headRef} className="sticky-head">
    <div className="calendar-head">
      {!span && <><button className="icon-button" aria-label={`Previous ${unit}`} onClick={() => step(-1)}><ChevronLeft size={18} /></button>
      <button className="icon-button" aria-label={`Next ${unit}`} onClick={() => step(1)}><ChevronRight size={18} /></button></>}
      <h1>{title}</h1>
      <TodayButton current={!span && showingToday} onClick={goToday} />
      <DateRange value={range} onChange={setRange} />
      <div className="calendar-filter calendar-view" role="group" aria-label="View">{([['month', 'Month'], ['week', 'Week'], ['list', 'List']] as const).map(([id, label]) => <button key={id} className={shownView === id ? 'on' : ''} aria-pressed={shownView === id} onClick={() => { setRange(NO_RANGE); setView(id); }}>{label}</button>)}</div>
      <div className="calendar-filter" role="group" aria-label="Show">{([['both', 'Both'], ['calendar', 'Calendar'], ['recordings', 'Recordings']] as const).map(([id, label]) => <button key={id} className={filter === id ? 'on' : ''} aria-pressed={filter === id} onClick={() => setFilter(id)}>{label}</button>)}</div>
      {!!calendar?.accounts.length && <button className="button compact subtle" disabled={calendar.syncing} onClick={() => void request('calendarSyncNow')}>{calendar.syncing ? <LoaderCircle size={14} className="spin" /> : <RefreshCw size={14} />} Sync calendars</button>}
      <button className="button compact primary" onClick={() => setEditing({ event: null })}><Plus size={15} /> New meeting</button>
    </div>
    <div className="calendar-legend"><span><i className="dot event" />Calendar</span><span><i className="dot capture" />Recordings</span><span><i className="dot imported" />Limitless history</span><span><Mic size={11} /> Auto-record</span>{(calendar?.accounts.length || 0) > 1 && calendar!.accounts.map(a => <span key={a.id}><i className={`acct-dot ${accountTone(a.id, calendar!.accounts)}`} />{a.email || calendarName({ source: a.provider, accountId: a.id }, calendar!.accounts)}</span>)}</div>
    </div>
    {shownView === 'week' && <div className="calendar-week" aria-label={title}>
      {week.map(day => <section key={day} id={`cal-day-${day}`} className={`cal-week-day${day === today ? ' today' : ''}`} onDoubleClick={e => { if (e.target === e.currentTarget) setEditing({ event: null, day }); }}>
        <h3><span>{short(day, { weekday: 'short' })}</span><strong>{Number(day.slice(8))}</strong></h3>
        {(byDay.get(day) || []).map(row)}
        {!byDay.get(day)?.length && <p className="cal-empty">Nothing</p>}
      </section>)}
    </div>}
    {shownView === 'list' && <div className="calendar-list">
      {listDays.length ? listDays.map(day => <section key={day} id={`cal-day-${day}`} className={`cal-list-day${day === today ? ' today' : ''}`}>
        <h3>{short(day, { weekday: 'long', month: 'long', day: 'numeric' })}{day === today && <span className="source-pill live">Today</span>}</h3>
        {(byDay.get(day) || []).map(row)}
        {!byDay.get(day)?.length && <p className="cal-empty">Nothing yet today.</p>}
      </section>) : <p className="muted">Nothing in {span ? rangeLabel(range) : monthTitle}.</p>}
    </div>}
    {shownView === 'month' && <div className="calendar-grid" role="grid" aria-label={title}>
      {WEEKDAYS.map(w => <div key={w} className="cal-weekday" role="columnheader">{w}</div>)}
      {weeks(month).flat().map(day => {
        const items = byDay.get(day) || [], shown = items.slice(0, 4);
        return <div key={day} role="gridcell" className={`cal-day${day.slice(0, 7) !== month ? ' outside' : ''}${day === today ? ' today' : ''}`} onDoubleClick={() => setEditing({ event: null, day })}>
          <span className="cal-date">{Number(day.slice(8))}</span>
          {shown.map(chip)}
          {items.length > shown.length && <button className="cal-more" onClick={() => setMore(day)}>+{items.length - shown.length} more</button>}
        </div>;
      })}
    </div>}
    {more && <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) setMore(null); }}><div className="modal cal-day-list" role="dialog" aria-modal="true" aria-label={more}>
      <div className="modal-heading"><h2>{dateOf(new Date(more + 'T12:00:00').getTime())}</h2><button className="icon-button" aria-label="Close" onClick={() => setMore(null)}><X size={20} /></button></div>
      <div className="cal-day-items">{(byDay.get(more) || []).map((item, i) => <div key={i} onClick={() => setMore(null)}>{chip(item, i)}</div>)}</div>
    </div></div>}
    {liveQuick && <QuickView item={liveQuick} accounts={calendar?.accounts || []} captures={allCaptures} request={request} onClose={() => setQuick(null)} onOpenCapture={onOpenCapture} onAsk={onAsk} onMeetings={onMeetings} onEdit={e => setEditing({ event: e })} />}
    {editing && <EventEditor event={editing.event} defaultDay={editing.day} accounts={calendar?.accounts || []} onClose={() => setEditing(null)}
      onSave={async (event, accountId) => { if (editing.event) await request('calendarUpdate', { id: editing.event.id, event }); else await request('calendarCreate', { event, ...(accountId ? { accountId } : {}) }); }} />}
  </div>;
}
