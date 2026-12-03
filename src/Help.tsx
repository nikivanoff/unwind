import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { LoaderCircle, MessageSquareText } from 'lucide-react';
import './help.css';

type Bridge = { request(method: string, args?: Record<string, unknown>): Promise<unknown> };

// **bold** and `code` inside one line of the guide.
function inline(text: string): ReactNode[] {
  const out: ReactNode[] = []; const re = /\*\*([^*]+)\*\*|`([^`]+)`/g; let at = 0, m: RegExpExecArray | null;
  while ((m = re.exec(text))) { if (m.index > at) out.push(text.slice(at, m.index)); out.push(m[1] ? <strong key={m.index}>{m[1]}</strong> : <code key={m.index}>{m[2]}</code>); at = m.index + m[0].length; }
  if (at < text.length) out.push(text.slice(at));
  return out;
}
export const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// The user guide (docs/USER_GUIDE.md): headings, paragraphs, bullet and numbered lists.
export function renderGuide(text: string): ReactNode[] {
  const blocks: ReactNode[] = []; let list: { ordered: boolean; items: ReactNode[] } | null = null; let para: string[] = [];
  const flushPara = (k: number) => { if (para.length) { blocks.push(<p key={`p${k}`}>{inline(para.join(' '))}</p>); para = []; } };
  const flushList = (k: number) => { if (list) { blocks.push(list.ordered ? <ol key={`l${k}`}>{list.items}</ol> : <ul key={`l${k}`}>{list.items}</ul>); list = null; } };
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trimEnd(), h = /^(#{1,3})\s+(.*)$/.exec(line), bullet = /^\s*-\s+(.*)$/.exec(line), num = /^\s*\d+\.\s+(.*)$/.exec(line);
    if (h) { flushPara(i); flushList(i); const Tag = (['h1', 'h2', 'h3'] as const)[h[1].length - 1]; blocks.push(<Tag key={i} id={h[1].length > 1 ? `guide-${slug(h[2])}` : undefined}>{inline(h[2])}</Tag>); return; }
    if (bullet || num) { flushPara(i); const ordered = !!num; if (list && list.ordered !== ordered) flushList(i); if (!list) list = { ordered, items: [] }; list.items.push(<li key={i}>{inline((bullet || num)![1])}</li>); return; }
    if (!line.trim()) { flushPara(i); flushList(i); return; }
    flushList(i); para.push(line.trim());
  });
  flushPara(-1); flushList(-1);
  return blocks;
}

export function Help({ bridge, onAsk }: { bridge?: Bridge; onAsk: () => void }) {
  const [text, setText] = useState<string | null>(null);
  useEffect(() => { bridge?.request('getGuide').then(r => setText((r as { text?: string })?.text || '')).catch(() => setText('')); }, [bridge]);
  const toc = useMemo(() => (text || '').split(/\r?\n/).map(l => /^##\s+(.*)$/.exec(l)?.[1]).filter((x): x is string => !!x), [text]);
  if (text === null) return <div className="help-page"><LoaderCircle className="spin" size={22} /></div>;
  return <div className="help-page">
    <nav className="help-toc" aria-label="Guide contents"><strong>Contents</strong>{toc.map(t => <a key={t} href={`#guide-${slug(t)}`} onClick={e => { e.preventDefault(); document.getElementById(`guide-${slug(t)}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }); }}>{t}</a>)}
      <button className="button compact" onClick={onAsk}><MessageSquareText size={14} /> Ask a question</button></nav>
    <article className="help-body">{text ? renderGuide(text) : <p>The user guide could not be found in this installation.</p>}</article>
  </div>;
}
