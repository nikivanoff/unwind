import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { ArrowUp, Brain, Check, ChevronDown, CircleAlert, Copy, Download, FileText, History, LoaderCircle, MessageSquarePlus, MessageSquareText, Settings2, Sparkles, Square, Trash2 } from 'lucide-react';
import './ask.css';

export type AskBridge = {
  request(method: string, args?: Record<string, unknown>): Promise<unknown>;
  onAsk?: (callback: (event: AskEvent) => void) => () => void;
};
export type Citation = { n: number; conversationId: string; kind: string; title: string; day: string; at: number; line: number; speaker: string | null; text: string; sessionId?: string; offset?: number };
type Message = { role: 'user' | 'assistant'; content: string; at?: string; error?: string; model?: string; citations?: Citation[]; retrieved?: { conversations: number; excerpts: number; scope: string | null } };
type Chat = { id: string; title: string; createdAt: string; updatedAt?: string; messages: Message[]; readOnly?: boolean; running?: boolean };
type ChatSummary = { id: string; title: string; createdAt: string; updatedAt?: string; turns: number; preview?: string; readOnly?: boolean };
type ListResponse = { chats: ChatSummary[]; imported: ChatSummary[]; model: string; running: string[] };
type AskEvent = { chatId: string; turnId: string; phase: 'searching' | 'reading' | 'thinking' | 'answering' | 'done' | 'error'; conversations?: number; excerpts?: number; scope?: string | null; text?: string; message?: Message };
type Live = { chatId: string; phase: AskEvent['phase']; conversations?: number; scope?: string | null; text: string };
type Props = { bridge?: AskBridge; model: string; aiEnabled: boolean; onOpen: (citation: Citation) => void; onSettings: () => void };

const SUGGESTIONS = ['What did I talk about yesterday?', 'Summarize my conversations this week', 'What did I promise to do recently?', 'When did I last talk about money or a budget?'];
export const clock = (ms: number) => new Date(ms).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const shortDate = (iso: string) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString([], { month: 'short', day: 'numeric' }); };

// Bold (**x**) and citation markers ([3]) inside one line of an answer.
function inline(text: string, citations: Map<number, Citation>, onCite: (c: Citation) => void): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /\*\*([^*]+)\*\*|\[(\d{1,3})\]/g;
  let at = 0, m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > at) out.push(text.slice(at, m.index));
    if (m[1]) out.push(<strong key={m.index}>{m[1]}</strong>);
    else {
      const c = citations.get(Number(m[2]));
      out.push(c ? <button key={m.index} className="cite" title={`${c.title} · ${clock(c.at)}`} onClick={() => onCite(c)}>{m[2]}</button> : <sup key={m.index} className="cite missing">{m[2]}</sup>);
    }
    at = m.index + m[0].length;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}
// Paragraphs and simple bullet lists, as local models write them.
export function Answer({ text, citations, onCite }: { text: string; citations: Citation[]; onCite: (c: Citation) => void }) {
  const map = useMemo(() => new Map(citations.map(c => [c.n, c])), [citations]);
  const blocks: ReactNode[] = [];
  let list: ReactNode[] = [];
  const flush = (key: number) => { if (list.length) { blocks.push(<ul key={`l${key}`}>{list}</ul>); list = []; } };
  text.split('\n').forEach((raw, i) => {
    const line = raw.trim();
    const bullet = line.match(/^(?:[-*•]|\d+[.)])\s+(.*)$/);
    if (bullet) { list.push(<li key={i}>{inline(bullet[1], map, onCite)}</li>); return; }
    flush(i);
    if (!line) return;
    const heading = line.match(/^#{1,4}\s+(.*)$/);
    blocks.push(heading ? <h4 key={i}>{inline(heading[1], map, onCite)}</h4> : <p key={i}>{inline(line, map, onCite)}</p>);
  });
  flush(-1);
  return <div className="answer-text">{blocks}</div>;
}

const cleanError = (e: unknown, fallback: string) => (e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : fallback);

/** Export one saved chat: Markdown or text file (through the app's confirm and save dialog) or Markdown on the clipboard. Same choices as a capture, without audio. */
export function ChatExport({ bridge, chatId, compact, onError }: { bridge?: AskBridge; chatId: string | null; compact?: boolean; onError: (message: string) => void }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    const esc = (e: globalThis.KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', close); document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', esc); };
  }, [open]);
  async function run(format: 'md' | 'txt' | 'copy') {
    setOpen(false);
    if (!bridge || !chatId) return;
    setBusy(true); onError('');
    try {
      await bridge.request('exportChat', { id: chatId, format });
      if (format === 'copy') { setCopied(true); setTimeout(() => setCopied(false), 2000); }
    } catch (e) { onError(cleanError(e, 'The export did not finish.')); }
    finally { setBusy(false); }
  }
  const icon = busy ? <LoaderCircle size={compact ? 15 : 14} className="spin" /> : copied ? <Check size={compact ? 15 : 14} /> : <Download size={compact ? 15 : 14} />;
  return <div className="capture-menu chat-export" ref={box}>
    {compact ? <button className="icon-button" aria-label={copied ? 'Copied' : 'Export this chat'} title="Export this chat" aria-haspopup="menu" aria-expanded={open} disabled={!chatId || busy} onClick={() => setOpen(v => !v)}>{icon}</button>
      : <button className="text-button" aria-haspopup="menu" aria-expanded={open} disabled={!chatId || busy} onClick={() => setOpen(v => !v)}>{icon}{copied ? 'Copied' : 'Export'}<ChevronDown size={12} /></button>}
    {open && <div className="capture-menu-list" role="menu">
      <button role="menuitem" onClick={() => void run('md')}><FileText size={14} />Chat for AI tools (Markdown)</button>
      <button role="menuitem" onClick={() => void run('txt')}><FileText size={14} />Chat as text (TXT)</button>
      <button role="menuitem" onClick={() => void run('copy')}><Copy size={14} />Copy chat to clipboard</button>
    </div>}
  </div>;
}

export function Ask({ bridge, model, aiEnabled, onOpen, onSettings }: Props) {
  const [list, setList] = useState<ListResponse | null>(null);
  const [chat, setChat] = useState<Chat | null>(null);
  const [live, setLive] = useState<Live | null>(null);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const [showImported, setShowImported] = useState(false);
  const [think, setThink] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const current = useRef<string | null>(null);
  current.current = chat?.id || null;

  const refresh = useCallback(async () => {
    if (!bridge) return;
    try { setList(await bridge.request('askList') as ListResponse); } catch (e) { setError(e instanceof Error ? e.message : 'Could not load chats.'); }
  }, [bridge]);
  const open = useCallback(async (id: string) => {
    if (!bridge) return;
    try { const c = await bridge.request('askGet', { id }) as Chat | null; if (c) { setChat(c); setLive(null); setError(''); } } catch (e) { setError(e instanceof Error ? e.message : 'Could not open that chat.'); }
  }, [bridge]);

  useEffect(() => { void refresh(); input.current?.focus(); }, [refresh]);
  useEffect(() => {
    if (!bridge?.onAsk) return;
    return bridge.onAsk(event => {
      if (event.chatId !== current.current) { if (event.phase === 'done' || event.phase === 'error') void refresh(); return; }
      if (event.phase === 'done' || event.phase === 'error') {
        setLive(null);
        setChat(c => (c && c.id === event.chatId && event.message ? { ...c, messages: [...c.messages, event.message] } : c));
        void refresh();
        return;
      }
      setLive(l => ({ chatId: event.chatId, phase: event.phase, conversations: event.conversations ?? l?.conversations, scope: event.scope ?? l?.scope, text: event.text ?? l?.text ?? '' }));
    });
  }, [bridge, refresh]);
  useEffect(() => { scroller.current?.scrollTo({ top: scroller.current.scrollHeight }); }, [chat?.messages.length, live?.text, live?.phase]);

  async function send(text = draft) {
    const question = text.trim();
    if (!bridge || !question || live) return;
    setError('');
    try {
      const { chatId } = await bridge.request('askSend', { chatId: chat && !chat.readOnly ? chat.id : null, question, think }) as { chatId: string };
      setDraft('');
      const at = new Date().toISOString();
      setChat(c => (c && c.id === chatId ? { ...c, messages: [...c.messages, { role: 'user', content: question, at }] } : { id: chatId, title: question, createdAt: at, messages: [{ role: 'user', content: question, at }] }));
      current.current = chatId;
      setLive({ chatId, phase: 'searching', text: '' });
      void refresh();
    } catch (e) { setError(e instanceof Error ? e.message : 'Ask failed.'); }
  }
  function keyDown(e: KeyboardEvent<HTMLTextAreaElement>) { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send(); } }
  async function remove(id: string) {
    if (!bridge) return;
    try { const next = await bridge.request('askDelete', { id }) as ListResponse; setList(next); if (chat?.id === id) { setChat(null); setLive(null); } } catch (e) { setError(e instanceof Error ? e.message : 'Could not delete that chat.'); }
  }

  const status = live && (live.phase === 'searching' ? 'Searching your conversations…' : live.phase === 'thinking' ? (live.text ? '' : 'Thinking it through…') : live.phase === 'reading' ? `Reading ${live.conversations || 0} conversation${live.conversations === 1 ? '' : 's'}${live.scope ? ` from ${live.scope}` : ''}…` : live.text ? '' : 'Thinking…');
  const ready = !!model;
  return <div className="ask-page">
    <aside className="ask-chats" aria-label="Ask chats">
      <button className="button primary new-chat" onClick={() => { setChat(null); setLive(null); setDraft(''); input.current?.focus(); }}><MessageSquarePlus size={16} /> New chat</button>
      <div className="chat-list">
        {(list?.chats || []).map(c => <div key={c.id} className={`chat-item ${chat?.id === c.id ? 'active' : ''}`}>
          <button className="chat-open" onClick={() => void open(c.id)}><strong>{c.title}</strong><span>{shortDate(c.updatedAt || c.createdAt)} · {c.turns} question{c.turns === 1 ? '' : 's'}</span></button>
          <button className="icon-button" aria-label={`Delete chat ${c.title}`} onClick={() => void remove(c.id)}><Trash2 size={14} /></button>
        </div>)}
        {list && !list.chats.length && <p className="muted text-small">Your questions and answers are saved here, encrypted on this PC.</p>}
        {!!list?.imported.length && <div className="imported-chats">
          <button className="text-link" onClick={() => setShowImported(v => !v)}><History size={14} /> Limitless Ask history ({list.imported.length})</button>
          {showImported && list.imported.map(c => <div key={c.id} className={`chat-item ${chat?.id === c.id ? 'active' : ''}`}><button className="chat-open" onClick={() => void open(c.id)}><strong>{c.title}</strong><span>{shortDate(c.createdAt)} · read-only</span></button></div>)}
        </div>}
      </div>
    </aside>
    <section className="ask-main">
      <div className="ask-head"><div><h1>Ask<span className="heading-dot">.</span></h1><p>Questions about your own conversations, answered by the AI on this computer from your transcripts, with links to the moments it used.</p></div>
        <div className="ask-head-tools">{chat && <ChatExport bridge={bridge} chatId={chat.id} onError={setError} />}<span className="ask-model">{ready ? <><Sparkles size={14} /> {model}</> : 'No local model chosen'}</span></div></div>
      {!ready && <div className="inline-warning"><CircleAlert size={16} /><div>Ask uses your local AI server (LM Studio or Ollama on this PC). Choose a server and model in Settings → Local AI. <button className="text-link" onClick={onSettings}><Settings2 size={13} /> Open Settings</button></div></div>}
      {ready && !aiEnabled && <p className="text-small muted">Automatic titles and summaries are off; Ask still works with the chosen model.</p>}
      <div className="ask-thread" ref={scroller}>
        {!chat && <div className="ask-empty"><MessageSquareText size={34} strokeWidth={1.4} /><h3>Ask anything about what you heard and said</h3><p>“Today”, “last Tuesday”, “this week” or a date narrows it to those days. Answers cite the lines they come from; click a number to open that moment in Captures.</p>
          <div className="suggestions">{SUGGESTIONS.map(s => <button key={s} disabled={!ready} onClick={() => void send(s)}>{s}</button>)}</div>
          <p className="hardware-note">Works best with a 7–9B model or larger (Qwen 3 8B/9B, Llama 3.1 8B). On a 16 GB PC without a graphics card, a 3–4B model handles short questions but may miss details. Everything stays on this computer.</p></div>}
        {chat?.messages.map((m, i) => <Fragment key={i}>
          {m.role === 'user' ? <div className="msg user"><p>{m.content}</p></div>
            : m.error ? <div className="msg assistant error"><CircleAlert size={15} /> {m.error}</div>
            : <div className="msg assistant">
              <Answer text={m.content} citations={m.citations || []} onCite={onOpen} />
              {!!m.citations?.length && <div className="sources"><span className="sources-label">Sources</span>{m.citations.map(c => <button key={c.n} className="source" onClick={() => onOpen(c)}><span className="source-n">{c.n}</span><span className="source-body"><strong>{c.title}</strong><span>{clock(c.at)}{c.speaker ? ` · ${c.speaker}` : ''}</span><em>{c.text}</em></span></button>)}</div>}
              {m.retrieved && !m.citations?.length && <p className="text-small muted">Read {m.retrieved.conversations} conversation{m.retrieved.conversations === 1 ? '' : 's'}; no lines were cited.</p>}
            </div>}
        </Fragment>)}
        {live && live.chatId === chat?.id && <div className="msg assistant live">
          {status && <p className="ask-status"><LoaderCircle size={14} className="spin" /> {status}</p>}
          {live.text && <Answer text={live.text} citations={[]} onCite={() => {}} />}
        </div>}
      </div>
      {error && <div className="inline-warning" role="alert"><CircleAlert size={16} /><div>{error}</div></div>}
      {chat?.readOnly ? <p className="text-small muted ask-readonly">This chat was imported from Limitless and is read-only. Start a new chat to ask your own questions.</p>
        : <div className="ask-input">
          <textarea ref={input} rows={2} placeholder={ready ? 'Ask about your conversations… (Enter to send, Shift+Enter for a new line)' : 'Choose a local AI model in Settings first'} value={draft} disabled={!ready} onChange={e => setDraft(e.target.value)} onKeyDown={keyDown} />
          {live ? <button className="button" aria-label="Stop answering" onClick={() => bridge && chat && void bridge.request('askStop', { chatId: chat.id })}><Square size={15} /> Stop</button>
            : <button className="button primary" aria-label="Send question" disabled={!ready || !draft.trim()} onClick={() => void send()}><ArrowUp size={16} /> Ask</button>}
          <label className="think-toggle" title="Lets a thinking model (such as Qwen 3.5) reason before it answers. Slower; sometimes better on hard questions."><input type="checkbox" checked={think} onChange={e => setThink(e.target.checked)} /><Brain size={14} /> Think it through</label>
        </div>}
    </section>
  </div>;
}
