import { Cpu, Download, LoaderCircle, Server, X, Zap } from 'lucide-react';
import './llm_engine.css';

export type LlmModelInfo = { label: string; bytes: number; installed: boolean; kind?: string };
export type LlmEngineSnapshot = {
  choice: 'builtin' | 'custom';
  engineInstalled: boolean;
  status: 'stopped' | 'starting' | 'running' | 'restarting' | 'error';
  error: string;
  endpoint: string;
  tier: { tier: 'gpu' | 'gpu-small' | 'cpu' | 'low'; text: string; ramGb: number; gpu: { name: string; totalMb: number } | null } | null;
  chat: LlmModelInfo;
  embed: LlmModelInfo;
  install: { done: number; total: number; file: string } | null;
  installError: string;
  chatModelId: string;
  embedModelId: string;
  version: string;
};

const gb = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;
const statusText: Record<LlmEngineSnapshot['status'], string> = {
  stopped: 'Not running. It starts by itself when the app needs AI, and stops when you quit.',
  starting: 'Starting…',
  running: 'Running on this PC.',
  restarting: 'Restarting after an unexpected stop…',
  error: 'Stopped with an error.',
};

/** Settings: built-in local AI engine (recommended) or the user's own server. */
export function LocalAiEngine({ engine, busy, invoke }: {
  engine?: LlmEngineSnapshot | null; busy: boolean;
  invoke: (method: string, args?: Record<string, unknown>) => unknown;
}) {
  if (!engine) return null;
  const builtin = engine.choice === 'builtin';
  const ready = engine.chat.installed && engine.embed.installed;
  const missing = [engine.chat, engine.embed].filter(m => !m.installed);
  const install = engine.install;
  const percent = install && install.total ? Math.floor((install.done / install.total) * 100) : 0;
  return <section className="surface settings-card llm-engine-settings">
    <div className="section-heading"><div><Cpu size={19} /><h2>Local AI engine</h2></div><span className={`badge ${builtin && ready ? 'mint' : ''}`}>{builtin ? (ready ? 'BUILT IN · READY' : 'BUILT IN · SETUP NEEDED') : 'YOUR OWN SERVER'}</span></div>
    <p>Titles, summaries, Ask and search run on an AI model on this PC. The built-in engine needs nothing else installed; or use a server you already run.</p>
    <div className="engine-choice" role="radiogroup" aria-label="Local AI engine">
      <label className={`engine-option ${builtin ? 'selected' : ''}`}><input type="radio" name="ai-engine" checked={builtin} disabled={busy || !engine.engineInstalled} onChange={() => invoke('setSettings', { aiEngine: 'builtin' })} /><span><strong><Zap size={14} /> Built-in (recommended)</strong><small>{engine.engineInstalled ? `llama.cpp ${engine.version.split(' ')[0]}, included with UnWind.` : 'Not included in this installation.'}</small></span></label>
      <label className={`engine-option ${!builtin ? 'selected' : ''}`}><input type="radio" name="ai-engine" checked={!builtin} disabled={busy} onChange={() => invoke('setSettings', { aiEngine: 'custom' })} /><span><strong><Server size={14} /> My own server</strong><small>LM Studio, Ollama or another OpenAI-compatible server on this PC.</small></span></label>
    </div>
    {builtin && <>
      <p className="tier-label"><strong>{engine.tier?.text || 'Checking what this PC can run…'}</strong></p>
      <div className="storage-row">
        <div><span className="field-label">Chat model</span><strong>{engine.chat.label}</strong><small>{engine.chat.installed ? 'Installed' : `Not downloaded · ${gb(engine.chat.bytes)}`}</small></div>
        <div><span className="field-label">Search model</span><strong>{engine.embed.label}</strong><small>{engine.embed.installed ? 'Installed' : `Not downloaded · ${gb(engine.embed.bytes)}`}</small></div>
      </div>
      {install ? <div className="tier-progress" role="status"><LoaderCircle size={14} className="spin" /> Downloading {install.file}: {gb(install.done)} of {gb(install.total)} ({percent}%) <button type="button" className="text-button" onClick={() => invoke('cancelLlmInstall')}><X size={13} /> Cancel</button></div>
        : missing.length > 0 && <div className="button-row"><button type="button" className="button primary" disabled={busy} onClick={() => invoke('installLlmModels')}><Download size={15} /> Download {missing.length > 1 ? 'the models' : 'the model'} ({gb(missing.reduce((n, m) => n + m.bytes, 0))})</button>
          {!engine.embed.installed && !engine.chat.installed && <button type="button" className="button compact" disabled={busy} onClick={() => invoke('installLlmModels', { searchOnly: true })}>Only the search model ({gb(engine.embed.bytes)})</button>}</div>}
      {engine.installError && !install && <p className="field-error">{engine.installError}</p>}
      <p className="text-small muted">Downloads only when you click, from pinned versions on Hugging Face; each file is checked against its published SHA-256 before use. Engine: {statusText[engine.status]}{engine.status === 'error' && engine.error ? ` ${engine.error}` : ''}</p>
    </>}
  </section>;
}
