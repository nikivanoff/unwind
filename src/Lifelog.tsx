import { copyText } from './clipboard';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Check, Plus, Tag, CalendarDays, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Clock3, Copy, Download, FileText, Info, LoaderCircle, MessageSquareText, Music, Pause, Pencil, Play, RotateCcw, Search as SearchIcon, Square, X } from 'lucide-react';
import { ConversationEditor } from './ConversationEditor';
import { Search } from './Search';
import type { SearchResult } from './Search';
import type { EditRequest } from './ConversationEditor';
import { briefRowOpen, dueDisplay, groupBriefConversations, plural, toggleBriefRow } from './format';
import { DateRange, NO_RANGE, TodayButton, useStickyHead, inRange, normalRange, rangeLabel } from './DateRange';
import type { Range } from './DateRange';
import './lifelog.css';

export type ConversationLine = { at: number; text: string; sessionId: string; offset: number; speaker?: string; section?: string; key?: string; sectionIndex?: number };
export type ConversationSpan = { sessionId: string; offset: number; duration: number; start: number };
export type Conversation = {
  id: string;
  start: number;
  end: number;
  duration: number;
  approximate: boolean;
  title: string;
  transcribed: boolean;
  spans: ConversationSpan[];
  lines: ConversationLine[];
  imported?: boolean;
  summary?: string;
  actionItems?: { text: string; due?: string; dueDate?: string }[];
  brief?: boolean;
  ai?: { model: string; at: string };
  edited?: boolean;
  noSpeech?: boolean;
};
type ImportedLine = { at: number; end: number; speaker: string; text: string; key?: string };
type ImportedConversation = { id: string; start: number; end: number; title: string; summary?: string; edited?: boolean; sections: { title: string; lines: ImportedLine[] }[] };
type Bridge = { request(method: string, args?: Record<string, unknown>): Promise<unknown> };
// Opened from Search: show that day, expand the conversation, highlight and scroll to the line, optionally play from it.
export type LifelogFocus = { conversationId: string; day: string; line: number; sessionId?: string; offset?: number; play?: boolean; nonce: number };
type Props = {
  conversations: Conversation[]; bridge?: Bridge; audioReady: (sessionId: string) => boolean; historyDays?: Record<string, number>; focus?: LifelogFocus | null;
  toolbar?: ReactNode; actions?: ReactNode;
  categories?: { list: string[]; byCapture: Record<string, string[]> }; onSetCategories?: (conversationId: string, names: string[]) => Promise<void> | void;
  onAsk?: (c: Conversation) => void; onDetails?: (sessionId: string) => void; onSearchOpen?: (result: SearchResult) => void;
};
type ExportFormat = 'audio' | 'md' | 'txt' | 'copy';
const SPEEDS = [0.75, 1, 1.25, 1.5, 2];
type Playing = { conversation: Conversation; spanIndex: number };

// First span at or after `from` whose audio is playable locally, or -1.
export function nextReadySpan(spans: ConversationSpan[], from: number, ready: (sessionId: string) => boolean) {
  for (let i = Math.max(0, from); i < spans.length; i++) if (ready(spans[i].sessionId)) return i;
  return -1;
}
// " · 2 parts" meta for a conversation spread over several part files; empty for a single span.
export function partsLabel(spans: Pick<ConversationSpan, 'sessionId'>[]) { return spans.length > 1 ? plural(new Set(spans.map(s => s.sessionId)).size, 'part') : ''; }
const COLLAPSED_LINES = 6;
const AUDIO_CACHE = 3;
/** Limitless history days opened at once for a From / To range (each is a separate read). */
const HISTORY_RANGE_DAYS = 31;

// Local calendar day as YYYY-MM-DD, matching electron/history.cjs.
const dayKey = (ms: number) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const dayStart = (key: string) => { const [y, m, d] = key.split('-').map(Number); return new Date(y, m - 1, d).getTime(); };
const speakerLabel = (speaker?: string) => (!speaker ? '' : /^\d+$/.test(speaker) ? `Speaker ${Number(speaker) + 1}` : speaker);
function fromImported(c: ImportedConversation): Conversation {
  const lines = c.sections.flatMap((section, si) => section.lines.map((line, i) => ({ at: line.at, text: line.text, sessionId: '', offset: 0, speaker: line.speaker, key: line.key, ...(i === 0 ? { section: section.title, sectionIndex: si } : {}) })));
  return { id: c.id, start: c.start, end: c.end, duration: (c.end - c.start) / 1000, approximate: false, title: c.title, transcribed: true, spans: [], lines, imported: true, ...(c.summary ? { summary: c.summary } : {}), ...(c.edited ? { edited: true } : {}) };
}
const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const lineClock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
function dayLabel(ms: number) {
  const day = new Date(ms); day.setHours(0, 0, 0, 0);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const diff = Math.round((today.getTime() - day.getTime()) / 86400000);
  const date = day.toLocaleDateString([], { month: 'long', day: 'numeric', year: day.getFullYear() === today.getFullYear() ? undefined : 'numeric' });
  return { relative: diff === 0 ? 'Today' : diff === 1 ? 'Yesterday' : day.toLocaleDateString([], { weekday: 'long' }), date };
}
function length(seconds: number) {
  const minutes = Math.round(seconds / 60);
  if (minutes < 1) return `${Math.max(1, Math.round(seconds))} sec`;
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}
function markdown(c: Conversation) {
  const body = c.lines.map(line => `${line.section ? `\n## ${line.section}\n\n` : ''}- ${lineClock(line.at)}${line.speaker ? ` ${speakerLabel(line.speaker)}` : ''}: ${line.text}`).join('\n');
  return `# ${c.title}\n\n${new Date(c.start).toLocaleString()} · ${length(c.duration)}\n\n${body || '_No transcript yet._'}\n`;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const monthKey = (key: string) => key.slice(0, 7);
/** Weeks (Sunday first) of one month as day keys, with null for blanks. */
export function monthGrid(month: string): (string | null)[][] {
  const [y, m] = month.split('-').map(Number);
  const first = new Date(y, m - 1, 1).getDay(), count = new Date(y, m, 0).getDate();
  const cells: (string | null)[] = Array.from({ length: first }, () => null);
  for (let d = 1; d <= count; d++) cells.push(`${month}-${String(d).padStart(2, '0')}`);
  while (cells.length % 7) cells.push(null);
  return Array.from({ length: cells.length / 7 }, (_, w) => cells.slice(w * 7, w * 7 + 7));
}
const shiftMonth = (month: string, by: number) => { const [y, m] = month.split('-').map(Number); const d = new Date(y, m - 1 + by, 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };

/** Month calendar: days with recordings carry a dot and open that day. */
function DayPicker({ day, known, onPick }: { day: string | null; known: Set<string>; onPick: (key: string) => void }) {
  const today = dayKey(Date.now());
  const [open, setOpen] = useState(false);
  const [month, setMonth] = useState(monthKey(day || today));
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { if (open) setMonth(monthKey(day || today)); }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', away); document.addEventListener('keydown', key);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', key); };
  }, [open]);
  const months = useMemo(() => [...known].map(monthKey).sort(), [known]);
  const earliest = months[0] || monthKey(today), latest = months[months.length - 1] || monthKey(today);
  const [y, m] = month.split('-').map(Number);
  const title = new Date(y, m - 1, 1).toLocaleDateString([], { month: 'long', year: 'numeric' });
  const inMonth = [...known].filter(k => monthKey(k) === month).length;
  return <div className="day-picker" ref={ref}>
    <button className="icon-button" aria-label="Pick a day" aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen(v => !v)}><CalendarDays size={17} /></button>
    {open && <div className="day-picker-pop" role="dialog" aria-label="Pick a day">
      <div className="day-picker-head">
        <button className="icon-button" aria-label="Previous month" disabled={month <= earliest} onClick={() => setMonth(shiftMonth(month, -1))}><ChevronLeft size={16} /></button>
        <strong>{title}</strong>
        <button className="icon-button" aria-label="Next month" disabled={month >= latest} onClick={() => setMonth(shiftMonth(month, 1))}><ChevronRight size={16} /></button>
      </div>
      <table className="day-picker-grid"><thead><tr>{WEEKDAYS.map(w => <th key={w} scope="col">{w.slice(0, 2)}</th>)}</tr></thead>
        <tbody>{monthGrid(month).map((week, i) => <tr key={i}>{week.map((key, j) => <td key={j}>{key && <button
          className={`day-cell${known.has(key) ? ' has' : ''}${key === day ? ' selected' : ''}${key === today ? ' today' : ''}`}
          disabled={!known.has(key)} aria-current={key === day ? 'date' : undefined}
          aria-label={`${new Date(dayStart(key)).toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}${known.has(key) ? ', has recordings' : ', no recordings'}`}
          onClick={() => { onPick(key); setOpen(false); }}>{Number(key.slice(8))}{known.has(key) && <span className="day-dot" />}</button>}</td>)}</tr>)}</tbody></table>
      <p className="day-picker-foot">{inMonth ? `${inMonth} ${inMonth === 1 ? 'day' : 'days'} with recordings` : 'No recordings this month'}</p>
    </div>}
  </div>;
}

/** Categories on one capture: its chips plus a picker (tick existing, or type a new one). */
function CategoryPicker({ chosen, list, onChange }: { chosen: string[]; list: string[]; onChange: (names: string[]) => void }) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', away); document.addEventListener('keydown', key);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', key); };
  }, [open]);
  const has = (n: string) => chosen.some(c => c.toLowerCase() === n.toLowerCase());
  const toggle = (n: string) => onChange(has(n) ? chosen.filter(c => c.toLowerCase() !== n.toLowerCase()) : [...chosen, n]);
  const add = () => { const n = draft.replace(/\s+/g, ' ').trim(); if (n && !has(n)) onChange([...chosen, n]); setDraft(''); };
  return <div className="capture-categories" ref={ref}>
    {chosen.map(c => <span key={c} className="category-chip">{c}</span>)}
    <button className="category-add" aria-label="Choose categories" aria-expanded={open} onClick={() => setOpen(v => !v)}>{chosen.length ? <Tag size={12} /> : <><Plus size={12} />Category</>}</button>
    {open && <div className="category-pop" role="dialog" aria-label="Categories">
      {list.map(n => <button key={n} className={has(n) ? 'on' : ''} role="menuitemcheckbox" aria-checked={has(n)} onClick={() => toggle(n)}><span className="check">{has(n) && <Check size={12} />}</span>{n}</button>)}
      <form onSubmit={e => { e.preventDefault(); add(); }}><input value={draft} maxLength={40} placeholder="New category…" aria-label="New category" onChange={e => setDraft(e.target.value)} /><button type="submit" disabled={!draft.trim()}><Plus size={13} /></button></form>
    </div>}
  </div>;
}

export function Lifelog({ conversations: allConversations, bridge, audioReady, historyDays, focus, toolbar, actions, onAsk, onDetails, onSearchOpen, categories, onSetCategories }: Props) {
  const [filter, setFilter] = useState('');
  const headRef = useStickyHead<HTMLDivElement>();
  // Captures with no speech (noise, coughs, a fan) are hidden unless asked for; an edited one always shows.
  const [showQuiet, setShowQuiet] = useState(false);
  const conversations = useMemo(() => (showQuiet ? allConversations : allConversations.filter(c => !c.noSpeech || c.edited)), [allConversations, showQuiet]);
  const catsOf = useCallback((id: string) => categories?.byCapture[id] || [], [categories]);
  const [query, setQuery] = useState('');
  const [menu, setMenu] = useState<string | null>(null);
  const [saving, setSaving] = useState('');
  const [speed, setSpeed] = useState(1);
  useEffect(() => {
    if (!menu) return;
    const away = (e: MouseEvent) => { if (!(e.target as HTMLElement).closest?.('.capture-menu')) setMenu(null); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenu(null); };
    document.addEventListener('mousedown', away); document.addEventListener('keydown', key);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', key); };
  }, [menu]);
  const days = useMemo(() => {
    const set = new Set(conversations.map(c => dayKey(c.start)));
    for (const key of Object.keys(historyDays || {})) set.add(key);
    const keys = [...set].sort().reverse(); // newest day first
    return { keys, known: set };
  }, [conversations, historyDays]);
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const today = dayKey(Date.now());
  // Today opens even before anything is recorded today; any other day must have captures.
  const day = selectedDay && (days.known.has(selectedDay) || selectedDay === today) ? selectedDay : days.keys[0] ?? null;
  const dayIndex = day ? days.keys.indexOf(day) : -1;
  // Neighbouring days with captures (keys run newest first), so stepping works from an empty today too.
  const olderDay = day ? days.keys.find(k => k < day) : undefined;
  const newerDay = day ? [...days.keys].reverse().find(k => k > day) : undefined;
  // A From / To range lists every capture on those days, newest first, under day headings.
  const [range, setRangeState] = useState<Range>(NO_RANGE);
  const ranged = normalRange(range);
  const setRange = (r: Range) => { setRangeState(r); window.scrollTo({ top: 0 }); };
  const shownDay = useCallback((key: string) => (ranged ? inRange(key, ranged) : key === day), [ranged?.from, ranged?.to, day]); // eslint-disable-line react-hooks/exhaustive-deps
  const quietCount = useMemo(() => allConversations.filter(c => c.noSpeech && !c.edited && shownDay(dayKey(c.start))).length, [allConversations, shownDay]);
  const [imported, setImported] = useState<{ key: string; conversations: Conversation[] } | null>(null);
  const [importedLoading, setImportedLoading] = useState(false);
  // Limitless history loads per day: the newest HISTORY_RANGE_DAYS days with history in a range.
  const historyInRange = useMemo(() => Object.keys(historyDays || {}).filter(k => (historyDays?.[k] || 0) > 0 && shownDay(k)).sort().reverse(), [historyDays, shownDay]);
  const historyLoad = historyInRange.slice(0, HISTORY_RANGE_DAYS), historyKey = historyLoad.join();
  const [historyReload, setHistoryReload] = useState(0);
  useEffect(() => {
    if (!bridge || !historyLoad.length) { setImported(null); return; }
    let active = true;
    setImportedLoading(true);
    Promise.all(historyLoad.map(date => bridge.request('getHistoryDay', { date })
      .then(result => ((result as { conversations?: ImportedConversation[] })?.conversations || []).map(fromImported))
      .catch(() => [] as Conversation[])))
      .then(lists => { if (active) setImported({ key: historyKey, conversations: lists.flat() }); })
      .finally(() => { if (active) setImportedLoading(false); });
    return () => { active = false; };
  }, [bridge, historyKey, historyReload]); // eslint-disable-line react-hooks/exhaustive-deps
  const visible = useMemo(() => {
    const own = conversations.filter(c => shownDay(dayKey(c.start)));
    const theirs = imported?.key === historyKey ? imported.conversations : [];
    const all = [...own, ...theirs].sort((a, b) => b.start - a.start);
    return filter ? all.filter(c => (categories?.byCapture[c.id] || []).some(n => n.toLowerCase() === filter.toLowerCase())) : all;
  }, [conversations, shownDay, imported, historyKey, filter, categories]);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [copied, setCopied] = useState('');
  const [openClips, setOpenClips] = useState<Set<string>>(new Set());
  // Editing: one conversation at a time; the last save can be undone.
  const [editing, setEditing] = useState<string | null>(null);
  const [undoable, setUndoable] = useState<{ id: string; imported: boolean } | null>(null);
  const [undoError, setUndoError] = useState('');
  async function saveEdit(req: EditRequest) {
    if (!bridge) throw new Error('Editing requires the UnWind desktop app.');
    await bridge.request('editConversation', req);
    setEditing(null); setUndoable({ id: req.conversationId, imported: req.imported }); setUndoError('');
    if (req.imported) setHistoryReload(n => n + 1);
  }
  async function undoEdit() {
    if (!bridge || !undoable) return;
    try { await bridge.request('undoConversationEdit'); if (undoable.imported) setHistoryReload(n => n + 1); setUndoable(null); }
    catch (e) { setUndoError(e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : 'Undo failed.'); }
  }

  const audioRef = useRef<HTMLAudioElement>(null);
  const cache = useRef(new Map<string, string>());
  const [playing, setPlaying] = useState<Playing | null>(null);
  const [paused, setPaused] = useState(true);
  const [loading, setLoading] = useState(false);
  const [position, setPosition] = useState(0);
  const [audioTime, setAudioTime] = useState(0);
  const [playError, setPlayError] = useState('');
  const activeSession = playing?.conversation.spans[playing.spanIndex]?.sessionId;

  useEffect(() => {
    if (!bridge || !activeSession) return;
    bridge.request('playbackActivity', { sessionId: activeSession, playing: !paused }).catch(() => {});
    return () => { bridge.request('playbackActivity', { sessionId: activeSession, playing: false }).catch(() => {}); };
  }, [bridge, activeSession, paused]);
  useEffect(() => () => audioRef.current?.pause(), []);

  const audioFor = useCallback(async (sessionId: string) => {
    const known = cache.current.get(sessionId);
    if (known) return known;
    if (!bridge) throw new Error('Playback requires the UnWind desktop app.');
    const result = await bridge.request('getAudio', { sessionId }) as { dataUrl?: string };
    if (!result?.dataUrl?.startsWith('data:')) throw new Error('The desktop app did not return playable audio.');
    cache.current.set(sessionId, result.dataUrl);
    while (cache.current.size > AUDIO_CACHE) cache.current.delete(cache.current.keys().next().value as string);
    return result.dataUrl;
  }, [bridge]);

  // current mirrors `playing` for audio event handlers; token and switching fence off events and late loads from a span being replaced.
  const current = useRef<Playing | null>(null);
  const token = useRef(0);
  const switching = useRef(false);
  const playSpan = useCallback(async (conversation: Conversation, spanIndex: number, offset?: number) => {
    const audio = audioRef.current;
    const ticket = ++token.current;
    audio?.pause();
    const index = audio ? nextReadySpan(conversation.spans, spanIndex, audioReady) : -1;
    if (index < 0 || !audio) {
      switching.current = false; current.current = null; setPlaying(null); setPaused(true); setLoading(false);
      if (conversation.spans[spanIndex]) setPlayError('This part of the conversation has no playable local audio.');
      return;
    }
    const span = conversation.spans[index];
    switching.current = true;
    current.current = { conversation, spanIndex: index }; setPlaying(current.current); setPlayError(''); setLoading(true);
    try {
      const url = await audioFor(span.sessionId);
      if (ticket !== token.current) return;
      if (audio.src !== url) {
        audio.src = url;
        await new Promise<void>((resolve, reject) => { audio.onloadedmetadata = () => resolve(); audio.onerror = () => reject(new Error('Unable to load this recording.')); });
        if (ticket !== token.current) return;
      }
      audio.currentTime = index === spanIndex && offset !== undefined ? offset : span.offset;
      switching.current = false;
      await audio.play();
      if (ticket === token.current) setPaused(false);
    } catch (err) {
      if (ticket !== token.current) return;
      switching.current = false;
      setPlayError(err instanceof Error ? err.message : 'Unable to play this recording.'); setPaused(true);
    } finally { if (ticket === token.current) setLoading(false); }
  }, [audioFor, audioReady]);

  const playFrom = useCallback((conversation: Conversation, sessionId: string, offset: number) => {
    const index = conversation.spans.findIndex(span => span.sessionId === sessionId && offset >= span.offset && offset < span.offset + span.duration);
    void playSpan(conversation, Math.max(0, index), index >= 0 ? offset : undefined);
  }, [playSpan]);

  // Move on to the next stretch when this one ends; the next may sit in another part file or have no audio.
  const advance = useCallback(() => {
    const now = current.current;
    if (!now || switching.current) return;
    const next = nextReadySpan(now.conversation.spans, now.spanIndex + 1, audioReady);
    if (next >= 0) void playSpan(now.conversation, next);
    else { token.current++; audioRef.current?.pause(); setPaused(true); } // nothing playable left: stop at this span's end
  }, [playSpan, audioReady]);

  // Search focus: go to the day and expand the conversation, then (once it is on
  // screen, imported days load asynchronously) scroll to the line and play.
  const handledFocus = useRef(0);
  useEffect(() => {
    if (!focus) return;
    setRangeState(NO_RANGE);
    setSelectedDay(focus.day);
    setExpanded(prev => (prev.has(focus.conversationId) ? prev : new Set(prev).add(focus.conversationId)));
  }, [focus]);
  useEffect(() => {
    if (!focus || handledFocus.current === focus.nonce) return;
    const conversation = visible.find(c => c.id === focus.conversationId);
    if (!conversation) return;
    handledFocus.current = focus.nonce;
    requestAnimationFrame(() => document.getElementById(`line-${focus.conversationId}-${focus.line}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }));
    if (focus.play && focus.sessionId && focus.offset !== undefined && audioReady(focus.sessionId)) playFrom(conversation, focus.sessionId, focus.offset);
  }, [focus, visible, playFrom, audioReady]);

  function onTimeUpdate() {
    const audio = audioRef.current;
    const now = current.current;
    const span = now?.conversation.spans[now.spanIndex];
    if (!audio || !span || switching.current) return;
    setPosition(span.start + Math.max(0, audio.currentTime - span.offset) * 1000);
    setAudioTime(audio.currentTime);
    if (audio.currentTime >= span.offset + span.duration - 0.05) advance();
  }
  function toggle() {
    const audio = audioRef.current;
    if (!audio || !playing || switching.current) return;
    if (audio.paused) void audio.play().then(() => setPaused(false)).catch(() => setPaused(true));
    else { audio.pause(); setPaused(true); }
  }
  function stop() { token.current++; switching.current = false; current.current = null; audioRef.current?.pause(); setPlaying(null); setPaused(true); setLoading(false); }
  async function copy(c: Conversation) {
    try { await copyText(markdown(c)); setCopied(c.id); setTimeout(() => setCopied(current => (current === c.id ? '' : current)), 2000); }
    catch (e) { setPlayError(e instanceof Error && /too long/.test(e.message) ? 'This transcript is too long for the clipboard. Use Download instead.' : 'The transcript could not be copied. Use Download instead.'); }
  }
  // Download: the stitched audio of every part, or the transcript for an LLM (Markdown) or as text.
  async function exportCapture(c: Conversation, format: ExportFormat) {
    setMenu(null);
    if (format === 'copy') { await copy(c); return; }
    if (!bridge) { setPlayError('Downloads require the UnWind desktop app.'); return; }
    setSaving(c.id); setPlayError('');
    try {
      await bridge.request('exportCapture', format === 'audio' ? { conversationId: c.id, format }
        : { format, conversation: { title: c.title, start: c.start, duration: c.duration, summary: c.summary || '', categories: catsOf(c.id), actionItems: c.actionItems || [], lines: c.lines.map(l => ({ at: l.at, text: l.text, speaker: l.speaker || '', ...(l.section ? { section: l.section } : {}) })) } });
    } catch (e) { setPlayError(e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : 'The download did not finish.'); }
    finally { setSaving(''); }
  }
  // Seek within the whole conversation: the bar spans every playable stretch in order.
  const playable = useCallback((c: Conversation) => c.spans.filter(s => audioReady(s.sessionId)), [audioReady]);
  function seekTo(c: Conversation, seconds: number) {
    let left = seconds;
    for (let i = 0; i < c.spans.length; i++) {
      const s = c.spans[i];
      if (!audioReady(s.sessionId)) continue;
      if (left <= s.duration || i === c.spans.length - 1) { void playSpan(c, i, s.offset + Math.max(0, Math.min(left, s.duration - 0.05))); return; }
      left -= s.duration;
    }
  }
  function elapsed(c: Conversation, spanIndex: number, audioTime: number) {
    let total = 0;
    for (let i = 0; i < spanIndex; i++) if (audioReady(c.spans[i].sessionId)) total += c.spans[i].duration;
    return total + Math.max(0, audioTime - (c.spans[spanIndex]?.offset || 0));
  }
  useEffect(() => { if (audioRef.current) audioRef.current.playbackRate = speed; }, [speed, playing]);

  // Collapse a long transcript from its top or bottom control, then bring the card's
  // header back into view so the reader is not left far below the shortened card.
  function collapse(id: string, from: HTMLElement) {
    const article = from.closest('article');
    setExpanded(prev => { const next = new Set(prev); next.delete(id); return next; });
    requestAnimationFrame(() => { if (article && article.getBoundingClientRect().top < 0) article.scrollIntoView({ block: 'start', behavior: 'smooth' }); });
  }
  const card = (c: Conversation) => {
    const open = expanded.has(c.id);
    const lines = open ? c.lines : c.lines.slice(0, COLLAPSED_LINES);
    const isCurrent = playing?.conversation.id === c.id;
    if (editing === c.id && day) return <article key={c.id} className="conversation-card editing">
      <header><div className="conversation-time">{clock(c.start)}{c.imported && <span className="source-tag">Limitless</span>}</div></header>
      <ConversationEditor conversation={c} day={day} speakerLabel={speakerLabel} lineClock={lineClock} onSave={saveEdit} onCancel={() => setEditing(null)} />
    </article>;
    return <article key={c.id} className={`conversation-card ${isCurrent ? 'current' : ''}`}>
      <header>
        <div className="conversation-time">{clock(c.start)}{c.imported && <span className="source-tag" title="Imported from your Limitless export. Text only; the export has no audio.">Limitless</span>}{c.approximate && <span className="approx" title="This recording has no pendant clock information; the time shown is when it was added.">time approximate</span>}</div>
        <div className="conversation-tools">
          {undoable?.id === c.id && <button className="text-button" onClick={() => void undoEdit()}><RotateCcw size={14} />Undo edit</button>}
          {onAsk && <button className="text-button" onClick={() => onAsk(c)} title="Ask the local AI about this capture"><MessageSquareText size={14} />Ask</button>}
          <div className="capture-menu">
            <button className="text-button" aria-haspopup="menu" aria-expanded={menu === c.id} disabled={saving === c.id} onClick={() => setMenu(m => (m === c.id ? null : c.id))}>{saving === c.id ? <LoaderCircle size={14} className="spin" /> : <Download size={14} />}{copied === c.id ? 'Copied' : 'Download'}<ChevronDown size={12} /></button>
            {menu === c.id && <div className="capture-menu-list" role="menu">
              <button role="menuitem" disabled={c.imported || !c.spans.some(s => audioReady(s.sessionId))} title={c.imported ? 'Imported Limitless captures have no audio.' : undefined} onClick={() => void exportCapture(c, 'audio')}><Music size={14} />Audio, all parts joined (WAV)</button>
              <button role="menuitem" onClick={() => void exportCapture(c, 'md')}><FileText size={14} />Transcript for AI tools (Markdown)</button>
              <button role="menuitem" onClick={() => void exportCapture(c, 'txt')}><FileText size={14} />Transcript as text (TXT)</button>
              <button role="menuitem" onClick={() => void exportCapture(c, 'copy')}><Copy size={14} />Copy transcript to clipboard</button>
            </div>}
          </div>
          {bridge && c.transcribed && <button className="text-button" disabled={!!editing} onClick={() => { setEditing(c.id); setExpanded(prev => new Set(prev).add(c.id)); }}><Pencil size={14} />Edit</button>}
          {onDetails && !c.imported && c.spans.length > 0 && <button className="text-button" title="Parts, transcription and delete for this capture's recordings" onClick={() => onDetails(c.spans[0].sessionId)}><Info size={14} />Details</button>}
        </div>
      </header>
      {undoable?.id === c.id && undoError && <p className="field-error" role="alert">{undoError}</p>}
      {onSetCategories && <CategoryPicker chosen={catsOf(c.id)} list={categories?.list || []} onChange={names => void onSetCategories(c.id, names)} />}
      <h2>{c.title}{c.ai && <span className="ai-tag" title={`Title, summary and sections written on this PC by ${c.ai.model}`}>AI</span>}{c.edited && <span className="edited-tag" title="You edited this conversation. Automatic transcription and the local AI keep your edits.">Edited</span>}</h2>
      {c.summary && <p className="conversation-summary">{c.summary}</p>}
      <div className="conversation-meta"><Clock3 size={13} />{clock(c.start)} · {length(c.duration)}{partsLabel(c.spans) && ` · ${partsLabel(c.spans)}`}{!c.transcribed && <span className="pending"><LoaderCircle size={12} className="spin" />transcript pending</span>}</div>
      {!c.imported && <button className="conversation-play" disabled={!c.spans.some(s => audioReady(s.sessionId))} onClick={() => (isCurrent ? toggle() : void playSpan(c, 0))}>{isCurrent && !paused ? <Pause size={14} /> : <Play size={14} />}{isCurrent && !paused ? 'Pause' : 'Play conversation'}</button>}
      {!!c.actionItems?.length && <ul className="conversation-actions">{c.actionItems.map((item, i) => <li key={i}><span className="action-dot" />{item.text}{(due => due && <em title={due.title}> · {due.title ? `Due ${due.text}` : due.text}</em>)(dueDisplay(item))}</li>)}</ul>}
      {open && c.lines.length > COLLAPSED_LINES && <div className="lines-collapse"><button className="text-button" title="Collapse this transcript" onClick={e => collapse(c.id, e.currentTarget)}><ChevronUp size={14} />Show less · {c.lines.length} lines</button></div>}
      {lines.length > 0 && <ol className="conversation-lines">
        {lines.map((line, i) => <li key={`${line.sessionId}-${line.offset}-${line.at}-${i}`} id={`line-${c.id}-${i}`} className={`${line.section ? 'with-section' : ''} ${c.imported ? 'with-speaker' : ''} ${focus?.conversationId === c.id && focus.line === i ? 'search-hit' : ''}`}>
          {line.section && <h3 className="conversation-section">{line.section}</h3>}
          <time>{lineClock(line.at)}</time>
          {c.imported ? <span className="speaker">{speakerLabel(line.speaker)}</span> : <button aria-label={`Play from ${lineClock(line.at)}`} disabled={!audioReady(line.sessionId)} onClick={() => playFrom(c, line.sessionId, line.offset)}><Play size={11} /></button>}
          <p>{!c.imported && line.speaker && <span className="speaker-local">{line.speaker}</span>}{line.text}</p>
        </li>)}
      </ol>}
      {c.lines.length > COLLAPSED_LINES && <button className="text-button show-more" onClick={e => (open ? collapse(c.id, e.currentTarget) : setExpanded(prev => new Set(prev).add(c.id)))}>{open ? 'Show less' : `Show all ${c.lines.length} lines`}</button>}
    </article>;
  };
  // One section per day: a single untitled one for a day, one under each day's heading for a range.
  const sections = useMemo(() => {
    const byDay: { day: string; items: Conversation[] }[] = [];
    for (const c of visible) { const k = dayKey(c.start); if (byDay.at(-1)?.day !== k) byDay.push({ day: k, items: [] }); byDay.at(-1)!.items.push(c); }
    return byDay.map(g => ({ day: g.day, rows: groupBriefConversations(g.items) }));
  }, [visible]);
  const label = day ? dayLabel(dayStart(day)) : null;
  const goToday = () => { setRangeState(NO_RANGE); setSelectedDay(today); setQuery(''); window.scrollTo({ top: 0, behavior: 'smooth' }); };
  return <div className="lifelog">
    <div ref={headRef} className="sticky-head">
    <div className="lifelog-daybar">
      {!ranged && <><button className="icon-button" aria-label="Previous day" disabled={!olderDay} onClick={() => olderDay && setSelectedDay(olderDay)}><ChevronLeft size={18} /></button>
      <button className="icon-button" aria-label="Next day" disabled={!newerDay} onClick={() => newerDay && setSelectedDay(newerDay)}><ChevronRight size={18} /></button>
      <DayPicker day={day} known={days.known} onPick={day => { setSelectedDay(day); setQuery(''); }} /></>}
      {ranged ? <h1><span>Captures</span> {rangeLabel(range)}</h1> : label ? <h1><span>{label.relative}</span> {label.date}</h1> : <h1>Captures</h1>}
      <TodayButton current={!ranged && day === today} onClick={goToday} />
      {!ranged && dayIndex > 0 && day !== today && <button className="text-button" onClick={() => setSelectedDay(days.keys[0])}>Latest day</button>}
      {toolbar && <div className="lifelog-toolbar">{toolbar}</div>}
    </div>
    <div className="captures-bar">
      <label className="captures-search"><SearchIcon size={17} /><input type="search" aria-label="Search captures" placeholder='Search every capture: words, names, "exact phrases"' value={query} onChange={e => setQuery(e.target.value)} onKeyDown={e => { if (e.key === 'Escape') setQuery(''); }} />{query && <button className="icon-button" aria-label="Clear search" onClick={() => setQuery('')}><X size={15} /></button>}</label>
      {!!categories?.list.length && <select className="category-filter" aria-label="Show category" value={filter} onChange={e => setFilter(e.target.value)}><option value="">All categories</option>{categories.list.map(n => <option key={n} value={n}>{n}</option>)}</select>}
      <DateRange value={range} onChange={setRange} />
      {actions && <div className="captures-actions">{actions}</div>}
    </div>
    </div>
    {ranged && historyInRange.length > historyLoad.length && <p className="quiet-note">Limitless history is shown for the newest {HISTORY_RANGE_DAYS} days in these dates ({historyInRange.length} have history). Narrow the dates to see the rest.</p>}
    {playError && <div className="lifelog-error" role="alert">{playError}</div>}
    {query.trim() ? <Search bridge={bridge} embedded query={query} onQueryChange={setQuery} onOpen={r => { setQuery(''); onSearchOpen?.(r); }} /> : <>
    {importedLoading && !visible.length && <div className="lifelog-empty"><LoaderCircle size={24} className="spin" /><p>{ranged ? 'Opening these days…' : 'Opening this day…'}</p></div>}
    {!importedLoading && !visible.length && (ranged || day === today) && <div className="lifelog-empty"><CalendarDays size={28} /><h2>{ranged ? 'No captures on these dates.' : 'Nothing captured today yet.'}</h2><p>{ranged ? 'Clear the dates to go back to one day at a time.' : 'Recordings from today appear here as they are copied. Use the arrows or the calendar to open an earlier day.'}</p></div>}
    {!importedLoading && !visible.length && !ranged && day !== today && <div className="lifelog-empty"><CalendarDays size={28} /><h2>No captures yet.</h2><p>Recordings from your pendant, this PC and imported audio appear here, grouped into conversations by the time they were recorded.</p></div>}
    {sections.map(section => <div className="lifelog-list" key={section.day} data-day={section.day}>
      {ranged && <h2 className="capture-day-head">{(l => <><span>{l.relative}</span> {l.date}</>)(dayLabel(dayStart(section.day)))}</h2>}
      {section.rows.map(row => {
        if (row.kind === 'conversation') return card(row.conversation);
        const list = row.conversations, open = briefRowOpen(row, openClips) || list.some(c => c.id === playing?.conversation.id);
        return <section key={row.id} className={`brief-group ${open ? 'open' : ''}`} aria-label="Short clips with no speech">
          <button className="brief-toggle" aria-expanded={open} onClick={() => setOpenClips(prev => toggleBriefRow(prev, row))}>
            {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}<strong>{list.length} short clips with no speech</strong>
            <span><Clock3 size={13} />{clock(list[list.length - 1].start)} – {clock(list[0].end)} · {length(list.reduce((t, c) => t + (c.duration || 0), 0))}</span>
          </button>
          {open && <div className="brief-cards">{list.map(c => card(c))}</div>}
        </section>;
      })}
    </div>)}
    {quietCount > 0 && <p className="quiet-note">{showQuiet ? <>Showing {plural(quietCount, 'clip')} with no speech (background sounds the speech model could not turn into words). <button className="text-button" onClick={() => setShowQuiet(false)}>Hide them</button></> : <>{plural(quietCount, 'clip')} with no speech {quietCount === 1 ? 'is' : 'are'} hidden (background sounds such as a fan, a sink or a cough). <button className="text-button" onClick={() => setShowQuiet(true)}>Show them</button></>}</p>}
    </>}
    <audio ref={audioRef} preload="metadata" onTimeUpdate={onTimeUpdate} onEnded={advance} onPause={() => setPaused(true)} onPlay={() => setPaused(false)} />
    {playing && (() => {
      const c = playing.conversation, total = playable(c).reduce((t, s) => t + s.duration, 0), at = Math.min(total, elapsed(c, playing.spanIndex, audioTime));
      const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
      return <div className="lifelog-player" role="region" aria-label="Conversation playback">
        <button className="icon-button" aria-label={paused ? 'Play' : 'Pause'} onClick={toggle} disabled={loading}>{loading ? <LoaderCircle size={18} className="spin" /> : paused ? <Play size={18} /> : <Pause size={18} />}</button>
        <div className="player-body">
          <div className="player-title"><strong>{c.title}</strong><span>{position ? lineClock(position) : clock(c.start)}{c.spans.length > 1 ? ` · part ${playing.spanIndex + 1} of ${c.spans.length}` : ''}</span></div>
          <div className="player-seek"><span>{mmss(at)}</span><input type="range" aria-label="Seek" min={0} max={Math.max(1, total)} step={0.5} value={at} onChange={e => seekTo(c, Number(e.target.value))} /><span>{mmss(total)}</span></div>
        </div>
        <select className="player-speed" aria-label="Playback speed" value={speed} onChange={e => setSpeed(Number(e.target.value))}>{SPEEDS.map(v => <option key={v} value={v}>{v}×</option>)}</select>
        <button className="icon-button" aria-label="Stop playback" onClick={stop}><Square size={16} /></button>
      </div>;
    })()}
  </div>;
}
