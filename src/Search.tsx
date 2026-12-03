import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { Bell, CalendarDays, LoaderCircle, MessageSquareText, Mic, MonitorSpeaker, Search as SearchIcon, Upload, X } from 'lucide-react';
import './search.css';

type Bridge = { request(method: string, args?: Record<string, unknown>): Promise<unknown> };
export type SearchResult = {
  kind: 'conversation' | 'limitless' | 'reminder' | 'chat';
  id: string; conversationId: string | null; title: string; titleHighlights: [number, number][];
  start: number; end: number; day: string; sources: string[]; at: number; line: number; speaker: string | null;
  snippet: string; highlights: [number, number][]; matched: number; of: number; phrase: boolean;
  sessionId?: string; offset?: number; status?: string; dueAt?: number | null; related?: boolean;
};
type Response = { results: SearchResult[]; total: number; documents: number; indexing: { done: number; total: number } | null; ms: number; semantic?: boolean };
type Item = { kind: string; title: string; lines: { at: number; text: string; speaker?: string }[]; status?: string; dueAt?: number | null };
export type SearchFocus = { conversationId: string; day: string; at: number; line: number; sessionId?: string; offset?: number; play?: boolean; nonce: number };
// embedded: inside Captures, whose own box drives the query (query/onQueryChange).
type Props = { bridge?: Bridge; onOpen: (result: SearchResult) => void; query?: string; onQueryChange?: (query: string) => void; embedded?: boolean };

const SOURCE_CHIPS: { id: string; label: string; icon: typeof Mic }[] = [
  { id: 'pendant', label: 'Pendant', icon: Mic },
  { id: 'pc', label: 'PC recordings', icon: MonitorSpeaker },
  { id: 'import', label: 'Imported audio', icon: Upload },
  { id: 'limitless', label: 'Limitless history', icon: CalendarDays },
  { id: 'reminder', label: 'Reminders', icon: Bell },
  { id: 'chat', label: 'Ask chats', icon: MessageSquareText },
];
const RANGES = [{ id: '', label: 'Any time' }, { id: '7', label: 'Last 7 days' }, { id: '30', label: 'Last 30 days' }, { id: '365', label: 'Last year' }];
const KIND_LABEL: Record<string, string> = { conversation: 'Conversation', limitless: 'Limitless', reminder: 'Reminder', chat: 'Ask chat' };
const pad = (n: number) => String(n).padStart(2, '0');
const dayKey = (ms: number) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
function dayTitle(day: string) {
  const [y, m, d] = day.split('-').map(Number); const date = new Date(y, m - 1, d);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const diff = Math.round((today.getTime() - date.getTime()) / 86400000);
  const label = date.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric', year: date.getFullYear() === today.getFullYear() ? undefined : 'numeric' });
  return diff === 0 ? `Today · ${label}` : diff === 1 ? `Yesterday · ${label}` : label;
}
// Text with the matched words marked.
export function marked(text: string, ranges: [number, number][]): ReactNode[] {
  const out: ReactNode[] = []; let at = 0;
  for (const [a, b] of [...ranges].sort((x, y) => x[0] - y[0])) {
    if (a < at) continue;
    if (a > at) out.push(text.slice(at, a));
    out.push(<mark key={a}>{text.slice(a, b)}</mark>); at = b;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

export function Search({ bridge, onOpen, query: controlled, onQueryChange, embedded = false }: Props) {
  const [own, setOwn] = useState('');
  const query = controlled ?? own;
  const setQuery = (value: string) => (onQueryChange ? onQueryChange(value) : setOwn(value));
  const [sources, setSources] = useState<string[]>([]);
  const [speaker, setSpeaker] = useState('');
  const [range, setRange] = useState('');
  const [response, setResponse] = useState<Response | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [active, setActive] = useState(0);
  const [preview, setPreview] = useState<{ id: string; item: Item | null } | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const seq = useRef(0);

  useEffect(() => { if (!embedded) input.current?.focus(); }, [embedded]);
  const filters = useMemo(() => {
    const f: Record<string, unknown> = {};
    if (sources.length) f.sources = sources;
    if (speaker) f.speaker = speaker;
    if (range) f.from = Date.now() - Number(range) * 86400000;
    return f;
  }, [sources, speaker, range]);
  useEffect(() => {
    if (!bridge) return;
    const ticket = ++seq.current;
    const run = () => {
      setLoading(true);
      bridge.request('search', { query, filters, limit: 100 })
        .then(result => { if (ticket === seq.current) { setResponse(result as Response); setError(''); setActive(0); setPreview(null); } })
        .catch(e => { if (ticket === seq.current) setError(e instanceof Error ? e.message : 'Search failed.'); })
        .finally(() => { if (ticket === seq.current) setLoading(false); });
    };
    const timer = setTimeout(run, query.trim() ? 120 : 0);
    return () => clearTimeout(timer);
  }, [bridge, query, filters]);
  // While imported history is still being indexed, ask again so new matches appear.
  useEffect(() => {
    if (!bridge || !response?.indexing) return;
    const again = setTimeout(() => { const ticket = ++seq.current; bridge.request('search', { query, filters, limit: 100 }).then(r => { if (ticket === seq.current) setResponse(r as Response); }).catch(() => {}); }, 1500);
    return () => clearTimeout(again);
  }, [bridge, response, query, filters]);

  const results = response?.results || [];
  const groups = useMemo(() => {
    const out: { day: string; items: { r: SearchResult; i: number }[] }[] = [];
    results.forEach((r, i) => { const day = r.day || dayKey(r.start); let g = out.find(x => x.day === day); if (!g) out.push(g = { day, items: [] }); g.items.push({ r, i }); });
    return out;
  }, [results]);

  async function open(r: SearchResult) {
    if (r.kind === 'conversation' || r.kind === 'limitless') { onOpen(r); return; }
    if (preview?.id === r.id) { setPreview(null); return; }
    setPreview({ id: r.id, item: null });
    try { const item = await bridge?.request('searchItem', { id: r.id }) as Item | null; setPreview({ id: r.id, item }); }
    catch { setPreview({ id: r.id, item: null }); }
  }
  function onKey(e: KeyboardEvent) {
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive(i => Math.min(results.length - 1, i + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(i => Math.max(0, i - 1)); }
    else if (e.key === 'Enter' && results[active]) { e.preventDefault(); void open(results[active]); }
    else if (e.key === 'Escape') { if (query) { e.preventDefault(); setQuery(''); } }
  }
  useEffect(() => { list.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: 'nearest' }); }, [active]);
  const toggleSource = (id: string) => setSources(prev => (prev.includes(id) ? prev.filter(s => s !== id) : [...prev, id]));

  return <div className={`search-page${embedded ? ' embedded' : ''}`} onKeyDown={onKey}>
    {!embedded && <div className="search-box">
      <SearchIcon size={20} />
      <input ref={input} type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder='Search everything you have said and heard: words, names, "exact phrases"' aria-label="Search" />
      {loading ? <LoaderCircle size={18} className="spin" /> : query && <button className="icon-button" aria-label="Clear search" onClick={() => { setQuery(''); input.current?.focus(); }}><X size={16} /></button>}
    </div>}
    <div className="search-filters" role="group" aria-label="Search filters">
      {SOURCE_CHIPS.map(chip => <button key={chip.id} className={`chip ${sources.includes(chip.id) ? 'on' : ''}`} aria-pressed={sources.includes(chip.id)} onClick={() => toggleSource(chip.id)}><chip.icon size={13} />{chip.label}</button>)}
      <select value={speaker} onChange={e => setSpeaker(e.target.value)} aria-label="Speaker"><option value="">Anyone speaking</option><option value="You">You said</option><option value="Others">Others said</option></select>
      <select value={range} onChange={e => setRange(e.target.value)} aria-label="Time range">{RANGES.map(r => <option key={r.id} value={r.id}>{r.label}</option>)}</select>
    </div>
    {response?.indexing && <p className="search-status" role="status"><LoaderCircle size={13} className="spin" />Reading your Limitless history into search… {response.indexing.done.toLocaleString()} of {response.indexing.total.toLocaleString()}</p>}
    {error && <p className="search-status error" role="alert">{error}</p>}
    {!query.trim() && <div className="search-empty"><SearchIcon size={28} /><h2>Find anything.</h2><p>Search every conversation from your pendant, your PC recordings and your imported Limitless history, plus reminders and Ask chats. Use quotes for an exact phrase. Press Ctrl+K from anywhere to come back here.</p>{response && <span>{response.documents.toLocaleString()} items searchable</span>}</div>}
    {query.trim() && response && !results.length && !loading && <div className="search-empty"><h2>No matches.</h2><p>Try fewer words, a different spelling, or remove a filter.{response.indexing ? ' Your Limitless history is still being read in.' : ''}</p></div>}
    {query.trim() && results.length > 0 && <p className="search-count">{response!.total > results.length ? `Top ${results.length} of ${response!.total.toLocaleString()} matches` : `${results.length} ${results.length === 1 ? 'match' : 'matches'}`} · {Math.max(1, Math.round(response!.ms))} ms{response!.semantic ? ' · words and meaning' : ''}</p>}
    <div className="search-results" ref={list} role="listbox" aria-label="Search results">
      {groups.map(g => <section key={g.day} className="search-day">
        <h3>{dayTitle(g.day)}</h3>
        {g.items.map(({ r, i }) => <div key={r.kind + r.id} className="search-result-wrap">
          <button data-index={i} role="option" aria-selected={i === active} className={`search-result ${i === active ? 'active' : ''}`} onMouseEnter={() => setActive(i)} onClick={() => void open(r)}>
            <div className="search-result-head"><span className={`kind kind-${r.kind}`}>{KIND_LABEL[r.kind]}</span><strong>{marked(r.title, r.titleHighlights)}</strong><time>{clock(r.at || r.start)}</time></div>
            <p>{r.speaker && <span className="search-speaker">{r.speaker}</span>}{marked(r.snippet, r.highlights)}</p>
            {r.related ? <span className="search-partial search-related" title="Found by meaning: it may not contain the words you typed">Related</span>
              : r.matched < r.of && <span className="search-partial">Matches {r.matched} of {r.of} words</span>}
          </button>
          {preview?.id === r.id && <div className="search-preview">
            {!preview.item ? <LoaderCircle size={16} className="spin" /> : <>
              {preview.item.status && <p className="search-preview-meta">Status: {preview.item.status}{preview.item.dueAt ? ` · due ${new Date(preview.item.dueAt).toLocaleString()}` : ''}</p>}
              {preview.item.lines.map((l, j) => <p key={j} className={j === r.line ? 'hit' : ''}>{l.speaker && <span className="search-speaker">{l.speaker}</span>}{l.text}</p>)}
            </>}
          </div>}
        </div>)}
      </section>)}
    </div>
  </div>;
}
