import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, LoaderCircle, RotateCcw, Trash2, X } from 'lucide-react';
import type { Conversation, ConversationLine } from './Lifelog';

// One editable line: the reference the desktop app uses to find it again
// (pendant: part session + segment start; imported: section:line key).
type Draft = { line: ConversationLine; text: string; speaker: string; startSpeaker: string; section: string; deleted: boolean };
export type EditRequest = {
  conversationId: string; imported: boolean; day?: string;
  title?: string; summary?: string;
  sections?: { ref: unknown; title: string }[];
  lines?: { ref: unknown; text?: string; speaker?: string; deleted?: boolean }[];
};

export function lineRef(c: Conversation, line: ConversationLine): unknown {
  return c.imported ? { key: line.key } : { sessionId: line.sessionId, offset: line.offset };
}
function sectionRef(c: Conversation, line: ConversationLine): unknown {
  return c.imported ? { section: line.sectionIndex } : { sessionId: line.sessionId, offset: line.offset };
}

// What changed between the conversation and the drafts; empty fields are omitted.
export function editRequest(c: Conversation, day: string, title: string, summary: string, drafts: Draft[]): EditRequest | null {
  const req: EditRequest = { conversationId: c.id, imported: !!c.imported, ...(c.imported ? { day } : {}) };
  let changed = false;
  if (title.trim() && title.trim() !== c.title) { req.title = title.trim(); changed = true; }
  if (summary.trim() !== (c.summary || '').trim()) { req.summary = summary.trim(); changed = true; }
  const sections: NonNullable<EditRequest['sections']> = [], lines: NonNullable<EditRequest['lines']> = [];
  for (const d of drafts) {
    // Headings are edited where they are shown (AI sections, Limitless sections).
    const canHead = d.line.section !== undefined && (!c.imported || d.line.sectionIndex !== undefined);
    if (canHead && d.section.trim() !== (d.line.section || '').trim()) sections.push({ ref: sectionRef(c, d.line), title: d.section.trim() });
    if (d.deleted) { lines.push({ ref: lineRef(c, d.line), deleted: true }); continue; }
    const edit: { ref: unknown; text?: string; speaker?: string } = { ref: lineRef(c, d.line) };
    if (d.text.trim() !== d.line.text.trim()) edit.text = d.text.trim();
    if (d.speaker.trim() !== d.startSpeaker.trim()) edit.speaker = d.speaker.trim();
    if (edit.text !== undefined || edit.speaker !== undefined) lines.push(edit);
  }
  if (sections.length) { req.sections = sections; changed = true; }
  if (lines.length) { req.lines = lines; changed = true; }
  return changed ? req : null;
}

const rowsFor = (text: string) => Math.min(8, Math.max(1, Math.ceil(text.length / 90)));

type Props = { conversation: Conversation; day: string; speakerLabel: (s?: string) => string; lineClock: (ms: number) => string; onSave: (req: EditRequest) => Promise<void>; onCancel: () => void };

export function ConversationEditor({ conversation: c, day, speakerLabel, lineClock, onSave, onCancel }: Props) {
  const [title, setTitle] = useState(c.title);
  const [summary, setSummary] = useState(c.summary || '');
  const [drafts, setDrafts] = useState<Draft[]>(() => c.lines.map(line => { const shown = speakerLabel(line.speaker); return { line, text: line.text, speaker: shown, startSpeaker: shown, section: line.section || '', deleted: false }; }));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const titleRef = useRef<HTMLInputElement>(null);
  useEffect(() => { titleRef.current?.focus(); }, []);
  const request = useMemo(() => editRequest(c, day, title, summary, drafts), [c, day, title, summary, drafts]);
  const update = (i: number, patch: Partial<Draft>) => setDrafts(prev => prev.map((d, j) => (j === i ? { ...d, ...patch } : d)));
  async function save() {
    if (!request) { onCancel(); return; }
    if (!title.trim()) { setError('The title cannot be empty.'); return; }
    setSaving(true); setError('');
    try { await onSave(request); }
    catch (e) { setError(e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : 'Saving failed. Nothing was changed.'); setSaving(false); }
  }
  function keys(e: React.KeyboardEvent) {
    if (e.key === 'Escape') { e.preventDefault(); onCancel(); }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void save(); }
  }
  return <div className="conversation-editor" onKeyDown={keys}>
    <label className="field-label" htmlFor={`title-${c.id}`}>Title</label>
    <input id={`title-${c.id}`} ref={titleRef} className="text-input editor-title" value={title} maxLength={300} onChange={e => setTitle(e.target.value)} />
    <label className="field-label" htmlFor={`summary-${c.id}`}>Summary</label>
    <textarea id={`summary-${c.id}`} className="text-input editor-summary" rows={rowsFor(summary) + 1} maxLength={20000} value={summary} placeholder="Optional summary" onChange={e => setSummary(e.target.value)} />
    <ol className="conversation-lines editing">
      {drafts.map((d, i) => <li key={`${d.line.sessionId}-${d.line.offset}-${d.line.key || ''}-${i}`} className={d.deleted ? 'deleted' : ''}>
        {d.line.section !== undefined && (!c.imported || d.line.sectionIndex !== undefined) ? <input className="text-input editor-section" aria-label={`Section heading before ${lineClock(d.line.at)}`} value={d.section} maxLength={300} placeholder="Section heading" disabled={d.deleted} onChange={e => update(i, { section: e.target.value })} /> : null}
        <time>{lineClock(d.line.at)}</time>
        <input className="text-input editor-speaker" aria-label={`Speaker at ${lineClock(d.line.at)}`} value={d.speaker} maxLength={60} placeholder="Speaker" disabled={d.deleted} onChange={e => update(i, { speaker: e.target.value })} />
        <textarea className="text-input editor-text" aria-label={`Line at ${lineClock(d.line.at)}`} rows={rowsFor(d.text)} value={d.text} disabled={d.deleted} onChange={e => update(i, { text: e.target.value })} />
        <button className="icon-button" aria-label={d.deleted ? `Keep the line at ${lineClock(d.line.at)}` : `Delete the line at ${lineClock(d.line.at)}`} title={d.deleted ? 'Keep this line' : 'Delete this line'} onClick={() => update(i, { deleted: !d.deleted })}>{d.deleted ? <RotateCcw size={14} /> : <Trash2 size={14} />}</button>
      </li>)}
    </ol>
    {!c.imported && <p className="text-small muted">Edits are saved to the recordings themselves: automatic transcription, re-transcription and the local AI never replace them.</p>}
    {c.imported && <p className="text-small muted">Edits to imported Limitless conversations are kept separately, so importing the same export again keeps them.</p>}
    {error && <p className="field-error" role="alert">{error}</p>}
    <div className="button-row">
      <button className="button primary compact" disabled={saving || !request} onClick={() => void save()}>{saving ? <LoaderCircle size={14} className="spin" /> : <Check size={14} />} Save</button>
      <button className="button compact" disabled={saving} onClick={onCancel}><X size={14} /> Cancel</button>
      <span className="text-small muted">Ctrl+Enter saves · Esc cancels</span>
    </div>
  </div>;
}
