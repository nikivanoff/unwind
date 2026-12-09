import { copyText } from './clipboard';
import { useState } from 'react';
import { Bot, Check, CircleAlert, Copy, KeyRound, LoaderCircle } from 'lucide-react';

export type McpSnapshot = { enabled: boolean; running: boolean; port: number | null; hasToken: boolean; error: string; url: string | null; log: { at: string; tool: string; query?: string; ms?: number; error?: string; refused?: string }[] };
type Bridge = { request(method: string, args?: Record<string, unknown>): Promise<unknown> };

export const MCP_WARNING = 'An agent you connect can read your transcripts; if it is a cloud service such as Claude, the excerpts it reads are sent to that provider.';

export function claudeCodeCommand(url: string, token: string) { return `claude mcp add --transport http unwind ${url} --header "Authorization: Bearer ${token}"`; }
export function genericConfig(url: string, token: string) { return JSON.stringify({ mcpServers: { 'unwind': { type: 'http', url, headers: { Authorization: `Bearer ${token}` } } } }, null, 2); }

function CopyButton({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  return <button className="button compact" aria-label={label} onClick={() => { void copyText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1500); }); }}>{done ? <Check size={14} /> : <Copy size={14} />} {done ? 'Copied' : 'Copy'}</button>;
}

export function McpSettings({ mcp, bridge }: { mcp?: McpSnapshot | null; bridge?: Bridge }) {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [portText, setPortText] = useState('');
  const enabled = !!mcp?.enabled;
  async function call(method: string, args?: Record<string, unknown>) {
    if (!bridge) return;
    setBusy(true); setError('');
    try { const r = await bridge.request(method, args) as { token?: string } | undefined; if (r?.token) setToken(r.token); if (method === 'mcpConfigure' && args?.enabled === false) setToken(''); }
    catch (e) { setError(e instanceof Error ? e.message : 'That did not work.'); }
    finally { setBusy(false); setConfirming(false); }
  }
  const url = mcp?.url || 'http://127.0.0.1:PORT/mcp';
  const shownToken = token || 'YOUR_TOKEN';
  return <section className="surface settings-card mcp-settings">
    <div className="section-heading"><div><Bot size={19} /><h2>Local agent access (MCP)</h2></div><span className={`badge ${mcp?.running ? 'mint' : ''}`}>{mcp?.running ? 'ON · THIS PC ONLY' : 'OFF'}</span></div>
    <p>Lets an AI agent on this computer, such as Claude Code, search and read your transcripts through the Model Context Protocol. Read-only: agents can't change, delete or record anything. Only programs on this PC that have the access token can connect.</p>
    <div className="setting-row"><div><label htmlFor="mcp-enabled">Allow local agents to read transcripts</label><p>{MCP_WARNING}</p></div>
      <label className="switch"><input id="mcp-enabled" type="checkbox" checked={enabled || confirming} disabled={busy || !bridge} onChange={e => { if (e.target.checked) setConfirming(true); else void call('mcpConfigure', { enabled: false }); }} /><span className="switch-track" /></label></div>
    {confirming && !enabled && <div className="inline-warning" role="alertdialog"><CircleAlert size={16} /><div><strong>Before you turn this on</strong><p>{MCP_WARNING} Turn it off or make a new token at any time to disconnect every agent.</p>
      <div className="button-row"><button className="button primary compact" disabled={busy} onClick={() => void call('mcpConfigure', { enabled: true })}>{busy ? <LoaderCircle size={14} className="spin" /> : null} Turn on</button><button className="button compact" onClick={() => setConfirming(false)}>Cancel</button></div></div></div>}
    {error && <p className="field-error">{error}</p>}
    {mcp?.error && <p className="field-error">{mcp.error}</p>}
    {enabled && <>
      <div className="storage-row"><div><span className="field-label">Address</span><strong>{mcp?.url || '—'}</strong></div><div><span className="field-label">Status</span><strong>{mcp?.running ? 'Listening on 127.0.0.1' : 'Not running'}</strong></div></div>
      {token ? <div className="mcp-token"><KeyRound size={16} /><code>{token}</code><CopyButton text={token} label="Copy access token" /><span className="text-small muted" style={{ width: '100%' }}>Shown only now. Copy it into your agent's settings; it isn't stored in readable form, so you'll need a new token if you lose it.</span></div>
        : <p className="text-small muted">The access token was shown when you turned this on. If you didn't save it, make a new one; agents using the old token are disconnected.</p>}
      <div className="button-row"><button className="button compact" disabled={busy} onClick={() => void call('mcpRegenerateToken')}><KeyRound size={14} /> New token (disconnects agents)</button>
        <label className="text-small muted" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>Port <input style={{ width: 80 }} inputMode="numeric" placeholder={String(mcp?.port || '')} value={portText} onChange={e => setPortText(e.target.value.replace(/\D/g, '').slice(0, 5))} /></label>
        <button className="button compact" disabled={busy || !portText} onClick={() => { void call('mcpConfigure', { enabled: true, port: Number(portText) }); setPortText(''); }}>Change port</button></div>
      <div className="mcp-snippet"><div className="mcp-snippet-head"><strong>Claude Code</strong><CopyButton text={claudeCodeCommand(url, shownToken)} label="Copy Claude Code command" /></div><pre>{claudeCodeCommand(url, shownToken)}</pre></div>
      <div className="mcp-snippet"><div className="mcp-snippet-head"><strong>Other MCP clients (JSON)</strong><CopyButton text={genericConfig(url, shownToken)} label="Copy JSON configuration" /></div><pre>{genericConfig(url, shownToken)}</pre>
        <p className="text-small muted">Uses Streamable HTTP. Claude Desktop only connects to local servers that run as a program (stdio), so it needs a bridge such as <code>npx mcp-remote {url} --header "Authorization: Bearer …"</code>, or an HTTP/remote connector where your plan offers one. Tools: search_transcripts, get_conversation, get_day, list_recent, list_reminders.</p></div>
      <div className="mcp-snippet"><strong>Recent agent access</strong>{mcp?.log.length ? <table className="mcp-log"><thead><tr><th>Time</th><th>Tool</th><th>Request</th></tr></thead><tbody>{mcp.log.slice(0, 20).map((l, i) => <tr key={i}><td>{new Date(l.at).toLocaleTimeString()}</td><td>{l.tool}</td><td className={l.refused || l.error ? 'refused' : ''}>{l.refused ? `Refused: ${l.refused}` : l.error ? `Error: ${l.error}` : l.query || '—'}{l.ms !== undefined ? ` · ${l.ms} ms` : ''}</td></tr>)}</tbody></table> : <p className="text-small muted">No agent has connected since the app started. The log keeps the time, tool and search words, never transcript text.</p>}</div>
    </>}
  </section>;
}
