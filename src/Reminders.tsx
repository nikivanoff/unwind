import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, CheckCircle2, Clock3, LoaderCircle, RotateCcw, X } from 'lucide-react';
import { dueDisplay } from './format';
import { DateRange, NO_RANGE, TodayButton, useStickyHead, inRange, rangeLabel } from './DateRange';
import type { Range } from './DateRange';
import './lifelog.css';

type Status = 'suggested' | 'accepted' | 'done' | 'dismissed';
type Reminder = { id: string; source: 'limitless' | 'ai'; title: string; body: string; createdAt: number; dueAt?: number | null; dueText?: string; dueDate?: string; sourceStart?: number | null; blurb?: string; status: Status };
type Bridge = { request(method: string, args?: Record<string, unknown>): Promise<unknown> };

const TABS: { id: Status; label: string }[] = [
  { id: 'suggested', label: 'Suggested' }, { id: 'accepted', label: 'Accepted' }, { id: 'done', label: 'Done' }, { id: 'dismissed', label: 'Dismissed' },
];
const PAGE = 60;
const dayLabel = (ms: number) => new Date(ms).toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric', year: new Date(ms).getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
const dayOf = (ms: number) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const time = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

// A local status change that a getReminders response may not reflect yet. settledFetch is the last fetch
// issued when the write succeeded; only a fetch issued after that is known to include the change.
export type ReminderOverride = { status: Status; settledFetch?: number };
export function mergeReminderOverrides(items: Reminder[], overrides: Map<string, ReminderOverride>, fetchId: number) {
  for (const [id, o] of [...overrides]) if (o.settledFetch !== undefined && fetchId > o.settledFetch) overrides.delete(id);
  return items.map(i => { const o = overrides.get(i.id); return o ? { ...i, status: o.status } : i; });
}

// Suggested reminders from imported Limitless history and from local AI, with
// Accept / Dismiss / Done kept in the encrypted library.
export function Reminders({ bridge, revision }: { bridge?: Bridge; revision: unknown }) {
  const [items, setItems] = useState<Reminder[] | null>(null);
  const headRef = useStickyHead<HTMLDivElement>();
  const [error, setError] = useState('');
  const [tab, setTab] = useState<Status>('suggested');
  const [shown, setShown] = useState(PAGE);
  const [open, setOpen] = useState<string | null>(null);
  const overrides = useRef(new Map<string, ReminderOverride>());
  const fetchSeq = useRef(0);
  useEffect(() => {
    if (!bridge) return;
    let active = true;
    const fetchId = ++fetchSeq.current;
    bridge.request('getReminders').then(r => { if (active) setItems(mergeReminderOverrides((r as { items: Reminder[] }).items || [], overrides.current, fetchId)); }).catch(e => { if (active) setError(e instanceof Error ? e.message : 'Reminders could not be opened.'); });
    return () => { active = false; };
  }, [bridge, revision]);
  // A From / To range keeps the reminders found on those days.
  const [range, setRange] = useState<Range>(NO_RANGE);
  useEffect(() => setShown(PAGE), [tab, range]);
  const inDates = useMemo(() => (items || []).filter(i => inRange(dayOf(i.createdAt), range)), [items, range]);
  const counts = useMemo(() => Object.fromEntries(TABS.map(t => [t.id, inDates.filter(i => i.status === t.id).length])), [inDates]);
  const visible = useMemo(() => inDates.filter(i => i.status === tab), [inDates, tab]);
  const today = dayOf(Date.now());
  // Today: out of a range that leaves today out, then to today's reminders (or the newest day before today).
  const goToday = () => {
    if (!inRange(today, range)) setRange(NO_RANGE);
    requestAnimationFrame(() => {
      const day = [...document.querySelectorAll<HTMLElement>('.reminder-day[data-day]')].find(el => (el.dataset.day || '') <= today);
      if (day) day.scrollIntoView({ block: 'start', behavior: 'smooth' }); else window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  };
  const groups = useMemo(() => {
    const out: { day: string; key: string; items: Reminder[] }[] = [];
    for (const item of visible.slice(0, shown)) {
      const day = dayLabel(item.createdAt);
      if (out.at(-1)?.day !== day) out.push({ day, key: dayOf(item.createdAt), items: [] });
      out.at(-1)!.items.push(item);
    }
    return out;
  }, [visible, shown]);
  async function setStatus(item: Reminder, status: Status) {
    if (!bridge) return;
    const override: ReminderOverride = { status };
    overrides.current.set(item.id, override);
    setItems(list => (list || []).map(i => (i.id === item.id ? { ...i, status } : i)));
    try { await bridge.request('setReminderStatus', { id: item.id, status }); override.settledFetch = fetchSeq.current; }
    catch (e) {
      if (overrides.current.get(item.id) !== override) return; // a newer change for this reminder owns it now
      overrides.current.delete(item.id);
      setItems(list => (list || []).map(i => (i.id === item.id ? { ...i, status: item.status } : i))); setError(e instanceof Error ? e.message : 'The reminder could not be updated.');
    }
  }
  return <div className="reminders">
    <div ref={headRef} className="sticky-head reminders-sticky">
      <div className="reminders-head"><h1>Reminders</h1><TodayButton onClick={goToday} /><DateRange value={range} onChange={setRange} /></div>
      <div className="reminder-tabs" role="tablist">{TABS.map(t => <button key={t.id} role="tab" aria-selected={tab === t.id} className={tab === t.id ? 'active' : ''} onClick={() => setTab(t.id)}>{t.label}<span>{(counts[t.id] || 0).toLocaleString()}</span></button>)}</div>
    </div>
    <p className="reminders-intro">Tasks found in your conversations: imported from Limitless, and suggested by local AI for new pendant recordings. Nothing is sent anywhere.{range.from || range.to ? <> <strong>Dates: {rangeLabel(range)}.</strong></> : null}</p>
    {error && <div className="lifelog-error" role="alert">{error}</div>}
    {!items && !error && <div className="lifelog-empty"><LoaderCircle size={24} className="spin" /><p>Opening reminders…</p></div>}
    {items && !visible.length && <div className="lifelog-empty"><CheckCircle2 size={28} /><h2>Nothing here.</h2><p>{range.from || range.to ? 'No reminders on these dates. Clear the dates to see every day.' : tab === 'suggested' ? 'Import your Limitless history or turn on local AI in Settings to see suggested reminders.' : 'Reminders you move here will appear in this list.'}</p></div>}
    {groups.map(group => <section key={group.day} className="reminder-day" data-day={group.key}><h2>{group.day}</h2>
      {group.items.map(item => <article key={item.id} className={`reminder-card ${item.status}`}>
        <button className="reminder-check" aria-label={item.status === 'done' ? 'Mark as not done' : 'Mark as done'} onClick={() => void setStatus(item, item.status === 'done' ? 'accepted' : 'done')}>{item.status === 'done' && <Check size={13} />}</button>
        <div className="reminder-main">
          <button className="reminder-title" onClick={() => setOpen(open === item.id ? null : item.id)}>{item.title || 'Untitled reminder'}</button>
          <div className="reminder-meta">
            <span className={`source-tag ${item.source}`}>{item.source === 'ai' ? 'Local AI' : 'Limitless'}</span>
            {item.dueAt ? <span className="due"><Clock3 size={12} /> Due {dayLabel(item.dueAt)} {time(item.dueAt)}</span> : (due => due && <span className="due" title={due.title}><Clock3 size={12} /> Due {due.text}</span>)(dueDisplay(item))}
            {item.sourceStart && <span>From a conversation at {time(item.sourceStart)}{item.blurb ? ` · ${item.blurb.slice(0, 90)}${item.blurb.length > 90 ? '…' : ''}` : ''}</span>}
          </div>
          {open === item.id && item.body && <p className="reminder-body">{item.body}</p>}
        </div>
        <div className="reminder-actions">
          {item.status === 'suggested' && <><button className="text-button" onClick={() => void setStatus(item, 'accepted')}><Check size={14} /> Accept</button><button className="text-button" onClick={() => void setStatus(item, 'dismissed')}><X size={14} /> Dismiss</button></>}
          {item.status !== 'suggested' && <button className="text-button" onClick={() => void setStatus(item, 'suggested')}><RotateCcw size={13} /> Undo</button>}
        </div>
      </article>)}
    </section>)}
    {visible.length > shown && <button className="text-button show-more" onClick={() => setShown(n => n + PAGE)}>Show {Math.min(PAGE, visible.length - shown)} more of {(visible.length - shown).toLocaleString()}</button>}
  </div>;
}
