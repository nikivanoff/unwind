import { copyText } from './clipboard';
import { useState } from 'react';
import { CircleAlert, Copy, KeyRound, LockKeyhole } from 'lucide-react';
import { ENCRYPTION_OFF, cleanGroup, enableAction, encryptionBadge, encryptionStateText, lastGroupMatches, recoveryGroups, recoveryLooksComplete } from './protection';
import type { EncryptionStatus } from './protection';
import './protection.css';

type Bridge = { request(method: string, args?: Record<string, unknown>): Promise<unknown> };
type Prepared = { recoveryKey: string; token: string };
type ShownKey = { recoveryKey: string; createdAt: number | null; current: boolean };

function RecoveryKey({ value }: { value: string }) {
  return <div className="recovery-key" aria-label="Recovery key">{recoveryGroups(value).map((group, i) => <span key={i}>{group}</span>)}</div>;
}

/** Settings: "Protect recordings on the pendant" (off by default). */
export function EncryptionSettings({ status, connected, bridge }: { status?: EncryptionStatus | null; connected: boolean; bridge?: Bridge }) {
  const s = status || ENCRYPTION_OFF;
  const [prepared, setPrepared] = useState<Prepared | null>(null);
  const [saved, setSaved] = useState(false);
  const [typed, setTyped] = useState('');
  const [shown, setShown] = useState<ShownKey[] | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [restoreText, setRestoreText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState('');
  const badge = encryptionBadge(s, { connected });
  const call = async <T,>(method: string, args: Record<string, unknown> = {}) => {
    if (!bridge) return undefined;
    setBusy(true); setError('');
    try { return await bridge.request(method, args) as T; }
    catch (e) { setError(e instanceof Error ? e.message : 'That did not work. Nothing was changed.'); return undefined; }
    finally { setBusy(false); }
  };
  const start = async () => {
    setShown(null); setRestoring(false); setSaved(false); setTyped('');
    const result = await call<Prepared>('encryptionPrepare');
    if (result?.recoveryKey) setPrepared(result);
  };
  const finish = async () => {
    if (!prepared || !lastGroupMatches(prepared.recoveryKey, typed)) return;
    const result = await call('encryptionEnable', { token: prepared.token, lastGroup: cleanGroup(typed) });
    if (result) { setPrepared(null); setTyped(''); setSaved(false); }
  };
  const copy = async (value: string) => {
    try { await copyText(value); setCopied(value); } catch { setError('The clipboard is not available. Write the key down instead.'); }
  };
  const toggle = (on: boolean) => {
    if (!on) { setPrepared(null); void call('encryptionDisable'); }
    else if (enableAction(s) === 'resume') { setShown(null); setRestoring(false); void call('encryptionResume'); }  // Same key and recovery key as before.
    else void start();
  };
  return <section className="surface settings-card encryption-settings"><div className="section-heading"><div><LockKeyhole size={19} /><h2>Protect recordings on the pendant</h2></div><Badge tone={badge.tone}>{badge.label}</Badge></div>
    <div className="setting-row"><div><label htmlFor="pendant-encryption">Encrypt recordings stored on the pendant</label><p>Off by default. When on, the pendant encrypts new recordings to a key that only this PC holds.</p></div><label className="switch"><input id="pendant-encryption" type="checkbox" checked={s.enabled || !!prepared} disabled={busy || !bridge || s.unreadable} onChange={e => toggle(e.target.checked)} /><span className="switch-track" /></label></div>
    <p role="status">{encryptionStateText(s, undefined, { connected })}</p>
    <p><strong>What it protects:</strong> recordings waiting on a lost or stolen pendant cannot be played without this PC or your recovery key.</p>
    <p><strong>What it does not protect:</strong> after the pendant restarts it records without encryption until it reconnects to this PC, so those recordings are not protected. The pendant’s status logs (battery, restarts, firmware messages) are never encrypted. Recordings already copied to this PC are protected by this PC’s own encrypted storage either way.</p>
    <div className="inline-warning"><CircleAlert size={16} /><div>If you lose both this PC and your recovery key, encrypted recordings that are still on the pendant can never be played. Nobody, including Limitless, can recover them.</div></div>
    {error && <div className="inline-warning" role="alert"><CircleAlert size={16} /><div>{error}</div></div>}
    {prepared && <div className="recovery-flow">
      <h3><KeyRound size={16} /> Your recovery key</h3>
      <p>Write it down or store it in a password manager, somewhere other than this PC. It is the only way to play encrypted recordings on the pendant from a new PC. You can show it again later from this page.</p>
      <RecoveryKey value={prepared.recoveryKey} />
      <div className="button-row"><Button className="compact" onClick={() => void copy(prepared.recoveryKey)}><Copy size={14} /> {copied === prepared.recoveryKey ? 'Copied' : 'Copy'}</Button></div>
      <label className="check-row"><input type="checkbox" checked={saved} onChange={e => setSaved(e.target.checked)} /> I stored my recovery key somewhere safe</label>
      {saved && <><label htmlFor="recovery-last-group" className="field-label">To confirm, type the last group of 4 characters</label>
        <input id="recovery-last-group" className="text-input" autoComplete="off" spellCheck={false} maxLength={8} value={typed} onChange={e => setTyped(e.target.value)} />
        <div className="button-row"><Button className="primary compact" disabled={busy || !lastGroupMatches(prepared.recoveryKey, typed)} onClick={() => void finish()}>Turn on protection</Button><Button className="compact" disabled={busy} onClick={() => setPrepared(null)}>Cancel</Button></div></>}
    </div>}
    {s.enabled && s.deviceKeyChanged && !prepared && <div className="button-row"><Button className="compact" disabled={busy} onClick={() => void start()}><KeyRound size={14} /> Make a new recovery key</Button></div>}
    <div className="button-row">
      {s.hasKey && !s.unreadable && <Button className="compact" disabled={busy} onClick={async () => { const r = await call<{ keys: ShownKey[] }>('encryptionShowRecovery'); if (r?.keys?.length) setShown(r.keys); }}>Show recovery key again</Button>}
      {shown && <Button className="compact" onClick={() => setShown(null)}>Hide</Button>}
      <Button className="compact" disabled={busy} onClick={() => { setRestoring(r => !r); setPrepared(null); }}>Restore from recovery key</Button>
    </div>
    {shown && <div className="recovery-flow">{shown.map((k, i) => <div key={i}><p>{k.current ? 'Current key' : 'Older key, still needed for recordings protected before it was replaced'}{k.createdAt ? ` · made ${new Date(k.createdAt).toLocaleDateString()}` : ''}</p><RecoveryKey value={k.recoveryKey} /></div>)}</div>}
    {restoring && <div className="recovery-flow">
      <p>Use this on a new PC, or after this PC lost its key, to read encrypted recordings still on the pendant. {connected ? '' : 'Connect the pendant afterwards so the key can be matched to it.'}</p>
      <label htmlFor="recovery-restore" className="field-label">Recovery key</label>
      <textarea id="recovery-restore" className="text-input recovery-input" autoComplete="off" spellCheck={false} rows={3} value={restoreText} onChange={e => setRestoreText(e.target.value)} />
      <div className="button-row"><Button className="primary compact" disabled={busy || !recoveryLooksComplete(restoreText)} onClick={async () => { const r = await call('encryptionRestore', { recoveryKey: restoreText }); if (r) { setRestoreText(''); setRestoring(false); } }}>Restore key</Button></div>
    </div>}
  </section>;
}

/** Device page: one line about the key push on this connection and what recordings showed. */
export function EncryptionDeviceLine({ status, connected = true }: { status?: EncryptionStatus | null; connected?: boolean }) {
  const s = status || ENCRYPTION_OFF;
  const warn = s.enabled && s.lastEvidence?.result === 'not_encrypting';
  return <p className={`auto-connect-summary${warn ? ' warn' : ''}`} role="status">{warn ? <CircleAlert size={13} /> : <LockKeyhole size={13} />} {encryptionStateText(s, undefined, { connected })}</p>;
}

function Button({ className = '', ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) { return <button className={`button ${className}`} {...props} />; }
function Badge({ children, tone = '' }: { children: React.ReactNode; tone?: string }) { return <span className={`badge ${tone}`}>{children}</span>; }
