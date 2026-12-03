import { useCallback, useEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { ArrowUp, CircleAlert, LoaderCircle, Maximize2, MessageSquarePlus, MessageSquareText, Square, X } from 'lucide-react';
import { Answer, ChatExport, clock } from './Ask';
import type { AskBridge, Citation } from './Ask';
import './chatdock.css';

type Message = { role: 'user' | 'assistant'; content: string; at?: string; error?: string; citations?: Citation[] };
type Chat = { id: string; title: string; messages: Message[]; focus?: { conversationId: string; title: string } };
type Live = { chatId: string; phase: string; conversations?: number; text: string };
export type ChatFocus = { conversationId: string; title: string; nonce: number };
type Props = {
  bridge?: AskBridge; model: string; open: boolean; focus: ChatFocus | null;
  onOpenChange: (open: boolean) => void; onClearFocus: () => void; onCite: (c: Citation) => void; onFullPage: () => void;
};

/** Floating chat, bottom right, on every screen. Opened from a capture it asks about that capture only. */
export function ChatDock({ bridge, model, open, focus, onOpenChange, onClearFocus, onCite, onFullPage }: Props) {
  const [chat, setChat] = useState<Chat | null>(null);
  const [live, setLive] = useState<Live | null>(null);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const current = useRef<string | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  current.current = chat?.id || null;

  // A new capture focus starts a new chat about it.
  const seenFocus = useRef(0);
  useEffect(() => {
    if (!focus || seenFocus.current === focus.nonce) return;
    seenFocus.current = focus.nonce;
    setChat(null); setLive(null); setError(''); setDraft('');
  }, [focus]);
  useEffect(() => { if (open) requestAnimationFrame(() => input.current?.focus()); }, [open, focus]);
  useEffect(() => {
    if (!bridge?.onAsk) return;
    return bridge.onAsk(event => {
      if (event.chatId !== current.current) return;
      if (event.phase === 'done' || event.phase === 'error') {
        setLive(null);
        if (event.message) { const message = event.message as Message; setChat(c => (c && c.id === event.chatId ? { ...c, messages: [...c.messages, message] } : c)); }
        return;
      }
      setLive(l => ({ chatId: event.chatId, phase: event.phase, conversations: event.conversations ?? l?.conversations, text: event.text ?? l?.text ?? '' }));
    });
  }, [bridge]);
  useEffect(() => { scroller.current?.scrollTo({ top: scroller.current.scrollHeight }); }, [chat?.messages.length, live?.text, live?.phase, open]);

  const send = useCallback(async () => {
    const question = draft.trim();
    if (!bridge || !question || live) return;
    setError('');
    try {
      const about = !chat && focus ? focus.conversationId : null;
      const { chatId } = await bridge.request('askSend', { chatId: chat?.id || null, question, ...(about ? { conversationId: about } : {}) }) as { chatId: string };
      setDraft('');
      const at = new Date().toISOString();
      setChat(c => (c && c.id === chatId ? { ...c, messages: [...c.messages, { role: 'user', content: question, at }] }
        : { id: chatId, title: question, messages: [{ role: 'user', content: question, at }], ...(about && focus ? { focus: { conversationId: about, title: focus.title } } : {}) }));
      current.current = chatId;
      setLive({ chatId, phase: 'searching', text: '' });
    } catch (e) { setError(e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : 'Ask failed.'); }
  }, [bridge, chat, draft, focus, live]);
  function keyDown(e: KeyboardEvent<HTMLTextAreaElement>) { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send(); } }
  function fresh() { setChat(null); setLive(null); setError(''); setDraft(''); onClearFocus(); input.current?.focus(); }

  const about = chat?.focus || (!chat && focus ? { conversationId: focus.conversationId, title: focus.title } : null);
  const status = live && !live.text && (live.phase === 'searching' ? (about ? 'Reading this capture…' : 'Searching your captures…') : live.phase === 'reading' ? `Reading ${live.conversations || 0} conversation${live.conversations === 1 ? '' : 's'}…` : 'Thinking…');

  if (!open) return <button className="chat-launcher" aria-label="Open Ask chat" title="Ask about your captures" onClick={() => onOpenChange(true)}><MessageSquareText size={22} /></button>;
  return <section className="chat-dock" role="dialog" aria-label="Ask chat">
    <header>
      <div><strong>Ask</strong>{about ? <span className="chat-about" title={about.title}>About: {about.title}</span> : <span className="chat-about all">All your captures</span>}</div>
      <div className="chat-dock-tools">
        <ChatExport bridge={bridge} chatId={chat?.id || null} compact onError={setError} />
        <button className="icon-button" aria-label="New chat" title="New chat about all your captures" onClick={fresh}><MessageSquarePlus size={16} /></button>
        <button className="icon-button" aria-label="Open the full Ask page" title="Open the full Ask page" onClick={onFullPage}><Maximize2 size={15} /></button>
        <button className="icon-button" aria-label="Close chat" onClick={() => onOpenChange(false)}><X size={16} /></button>
      </div>
    </header>
    <div className="chat-dock-thread" ref={scroller}>
      {!chat && <div className="chat-dock-empty">
        <MessageSquareText size={26} strokeWidth={1.5} />
        <p>{about ? <>Ask anything about <strong>{about.title}</strong>: a summary, what was decided, who said what, the action items.</> : 'Ask about anything you heard or said. Answers cite the moments they come from; click a number to open it.'}</p>
        {!model && <p className="field-error">Choose a local AI model in Settings → Local AI first.</p>}
      </div>}
      {chat?.messages.map((m, i) => m.role === 'user' ? <div key={i} className="msg user"><p>{m.content}</p></div>
        : m.error ? <div key={i} className="msg assistant error"><CircleAlert size={14} /> {m.error}</div>
        : <div key={i} className="msg assistant"><Answer text={m.content} citations={m.citations || []} onCite={onCite} />
          {!!m.citations?.length && <div className="chat-dock-sources">{m.citations.slice(0, 6).map(c => <button key={c.n} onClick={() => onCite(c)} title={c.text}><span>{c.n}</span>{clock(c.at)}</button>)}</div>}</div>)}
      {live && live.chatId === chat?.id && <div className="msg assistant live">{status && <p className="ask-status"><LoaderCircle size={13} className="spin" /> {status}</p>}{live.text && <Answer text={live.text} citations={[]} onCite={() => {}} />}</div>}
    </div>
    {error && <p className="chat-dock-error" role="alert"><CircleAlert size={14} /> {error}</p>}
    <div className="chat-dock-input">
      <textarea ref={input} rows={2} value={draft} disabled={!model} placeholder={about ? 'Ask about this capture…' : 'Ask about your captures…'} onChange={e => setDraft(e.target.value)} onKeyDown={keyDown} />
      {live ? <button className="icon-button" aria-label="Stop answering" onClick={() => bridge && chat && void bridge.request('askStop', { chatId: chat.id })}><Square size={15} /></button>
        : <button className="icon-button send" aria-label="Send question" disabled={!model || !draft.trim()} onClick={() => void send()}><ArrowUp size={16} /></button>}
    </div>
  </section>;
}
