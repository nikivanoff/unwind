import { useEffect, useRef } from 'react';
import { X } from 'lucide-react';
import './daterange.css';

/** Days as YYYY-MM-DD in local time; '' means that side is open. */
export type Range = { from: string; to: string };
export const NO_RANGE: Range = { from: '', to: '' };

/** The range with a reversed pair swapped, or null when neither side is set. */
export function normalRange(range: Range): Range | null {
  const { from, to } = range;
  if (!from && !to) return null;
  return from && to && from > to ? { from: to, to: from } : { from, to };
}

/** Whether a day (YYYY-MM-DD) falls inside the range, both ends included; true when no range is set. */
export function inRange(day: string, range: Range) {
  const r = normalRange(range);
  return !r || ((!r.from || day >= r.from) && (!r.to || day <= r.to));
}

/** A range with an open side closed `span` days from the set side (lists that cannot run forever). */
export function boundedRange(range: Range, span = 90): Range | null {
  const r = normalRange(range);
  if (!r) return null;
  const shift = (day: string, by: number) => { const d = new Date(`${day}T12:00:00`); d.setDate(d.getDate() + by); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  return { from: r.from || shift(r.to, -span), to: r.to || shift(r.from, span) };
}

/** Every day of a closed range, in order; at most `max` days. */
export function rangeDays(range: Range, max = 400) {
  const r = normalRange(range);
  if (!r?.from || !r.to) return [];
  const out: string[] = [];
  for (let d = new Date(`${r.from}T12:00:00`); out.length < max; d.setDate(d.getDate() + 1)) {
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    if (key > r.to) break;
    out.push(key);
  }
  return out;
}

/** Short words for an active range, for headings: "Dec 1 – Dec 14, 2026", "From Dec 1", "Until Dec 14". */
export function rangeLabel(range: Range) {
  const r = normalRange(range);
  if (!r) return '';
  const fmt = (day: string, year: boolean) => new Date(`${day}T12:00:00`).toLocaleDateString([], { month: 'short', day: 'numeric', year: year ? 'numeric' : undefined });
  if (r.from && r.to) return r.from === r.to ? fmt(r.from, true) : `${fmt(r.from, r.from.slice(0, 4) !== r.to.slice(0, 4))} – ${fmt(r.to, true)}`;
  return r.from ? `From ${fmt(r.from, true)}` : `Until ${fmt(r.to, true)}`;
}

/** From / To date fields with a Clear button. */
export function DateRange({ value, onChange }: { value: Range; onChange: (range: Range) => void }) {
  const active = !!(value.from || value.to);
  return <div className={`date-range${active ? ' active' : ''}`} role="group" aria-label="Filter by dates">
    <label><span>From</span><input type="date" value={value.from} max={value.to || undefined} onChange={e => onChange({ ...value, from: e.target.value })} /></label>
    <label><span>To</span><input type="date" value={value.to} min={value.from || undefined} onChange={e => onChange({ ...value, to: e.target.value })} /></label>
    {/* always laid out, so setting the first date never shifts the field the person is about to click */}
    <button className="date-range-clear" aria-label="Clear dates" title="Clear dates" hidden={!active} style={active ? undefined : { display: 'inline-flex', visibility: 'hidden' }} onClick={() => onChange(NO_RANGE)}><X size={14} /></button>
  </div>;
}

/** The same Today button everywhere. */
export function TodayButton({ onClick, current }: { onClick: () => void; current?: boolean }) {
  return <button className={`today-button${current ? ' current' : ''}`} aria-label="Go to today" onClick={onClick}>Today</button>;
}

/** Ref for a view's sticky head: keeps --sticky-h (its height) current, so a day scrolled to or a pinned
 *  control lands below the head instead of under it. */
export function useStickyHead<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  useEffect(() => {
    const el = ref.current, root = document.documentElement;
    if (!el) return;
    const set = () => root.style.setProperty('--sticky-h', `${Math.ceil(el.getBoundingClientRect().height)}px`);
    set();
    const watch = typeof ResizeObserver === 'function' ? new ResizeObserver(set) : null;
    watch?.observe(el);
    return () => { watch?.disconnect(); root.style.removeProperty('--sticky-h'); };
  }, []);
  return ref;
}
