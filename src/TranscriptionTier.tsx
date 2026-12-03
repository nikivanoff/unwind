import { useState } from 'react';
import { Cpu, Download, Gauge, LoaderCircle, RefreshCw, X, Zap } from 'lucide-react';

export type TranscriptionHardware = {
  tier: 'best' | 'good' | 'basic';
  possible: 'best' | 'good' | 'basic';
  ramGb: number | null;
  cpuThreads: number | null;
  gpu: { name: string; vramMb: number | null } | null;
  gpuUsable: boolean;
  cudaRuntime: boolean;
  turboInstalled: boolean;
  turboBytes: number | null;
  cudaBytes: number | null;
  turboCpuMinutesPerHour: number | null;
};
export type ModelInstall = { kind: 'turbo' | 'cuda'; done: number; total: number; error: string } | null;
export type UpgradeBatch = { batch: string; total: number; queued: number; done: number; skipped: number; failed: number; canceled: number } | null;

/** Re-transcribe older recordings with the better model (Settings), with progress and cancel. */
export function UpgradeTranscripts({ betterModel, upgrade, running, busy, invoke }: {
  betterModel?: string; upgrade?: UpgradeBatch; running?: boolean; busy: boolean;
  invoke: (method: string, args?: Record<string, unknown>) => unknown;
}) {
  const [range, setRange] = useState('30');
  if (!betterModel) return null;
  const active = !!upgrade && upgrade.queued > 0;
  const finished = upgrade && !active ? upgrade.done : 0;
  return <div className="tier-upgrade">
    <strong>Re-transcribe older recordings with {betterModel}</strong>
    <p>Recordings transcribed by a smaller model keep their transcript until you ask. This runs in the background, after new recordings, and never replaces a transcript you edited; the previous transcript is kept.</p>
    {active ? <div className="tier-progress" role="status"><LoaderCircle size={14} className="spin" /> {running ? 'Re-transcribing' : 'Waiting to re-transcribe'}: {upgrade!.done} of {upgrade!.total - upgrade!.skipped - upgrade!.canceled} done <button type="button" className="text-button" onClick={() => invoke('cancelTranscriptUpgrades')}><X size={13} /> Cancel</button></div>
      : <div className="tier-upgrade-row">
        <select aria-label="Recordings to re-transcribe" value={range} onChange={e => setRange(e.target.value)}>
          <option value="7">from the last 7 days</option><option value="30">from the last 30 days</option><option value="90">from the last 90 days</option><option value="all">all recordings</option>
        </select>
        <button type="button" className="button compact" disabled={busy} onClick={() => invoke('upgradeTranscripts', range === 'all' ? { all: true } : { days: Number(range) })}><RefreshCw size={14} /> Re-transcribe</button>
      </div>}
    {!active && upgrade && upgrade.total > 0 && <p className="text-small muted">Last run: {finished} re-transcribed{upgrade.skipped ? `, ${upgrade.skipped} kept (edited or already current)` : ''}{upgrade.failed ? `, ${upgrade.failed} failed` : ''}{upgrade.canceled ? `, ${upgrade.canceled} canceled` : ''}.</p>}
  </div>;
}

const gb = (bytes: number | null | undefined, fallback: string) => bytes ? `${(bytes / 1e9).toFixed(1)} GB` : fallback;

/** Plain-language tier for this PC, and the consented downloads that raise it. */
export function TranscriptionTierPanel({ hardware, install, usingTurbo, busy, invoke }: {
  hardware?: TranscriptionHardware | null; install?: ModelInstall; usingTurbo: boolean; busy: boolean;
  invoke: (method: string, args?: Record<string, unknown>) => unknown;
}) {
  if (!hardware) return <div className="tier-panel" role="status"><Gauge size={16} /> Checking what this PC can run…</div>;
  const tier = usingTurbo ? (hardware.gpuUsable && hardware.cudaRuntime ? 'best' : 'good') : 'basic';
  const minutes = hardware.turboCpuMinutesPerHour;
  const label = tier === 'best'
    ? `Best: NVIDIA GPU (${hardware.gpu?.name || 'NVIDIA'}) — Whisper large-v3-turbo`
    : tier === 'good'
      ? `Good: this PC's processor — Whisper large-v3-turbo${minutes ? `, about ${minutes} min per hour of audio` : ''}`
      : 'Basic: bundled Whisper Tiny — lower accuracy';
  const explain = tier === 'best'
    ? 'The most accurate local model, transcribed many times faster than real time on your graphics card.'
    : tier === 'good'
      ? 'About as accurate as the largest Whisper model, running on the processor in the background.'
      : 'Tiny is quick to set up but mishears words and can invent sentences when the audio is unclear.';
  const canTurbo = !usingTurbo && hardware.possible !== 'basic';
  const canCuda = usingTurbo && hardware.gpuUsable && !hardware.cudaRuntime;
  const progress = install && install.total ? Math.min(100, Math.round(install.done / install.total * 100)) : 0;
  return <div className={`tier-panel tier-${tier}`}>
    <div className="tier-head">{tier === 'best' ? <Zap size={16} /> : <Cpu size={16} />}<strong>{label}</strong></div>
    <p>{explain}</p>
    <p className="tier-machine">This PC: {hardware.ramGb ? `${Math.round(hardware.ramGb)} GB memory` : 'memory unknown'}, {hardware.cpuThreads || '?'} processor threads{hardware.gpu ? `, ${hardware.gpu.name}${hardware.gpu.vramMb ? ` (${Math.round(hardware.gpu.vramMb / 1024)} GB)` : ''}` : ', no NVIDIA graphics card'}. {hardware.possible === 'best' ? 'It can run the best tier.' : hardware.possible === 'good' ? 'It can run the good tier; the best tier needs an NVIDIA graphics card with 6 GB or more.' : 'The more accurate model needs about 16 GB of memory; this PC stays on the basic tier.'}</p>
    {install && !install.error && <div className="tier-progress" role="status"><LoaderCircle size={14} className="spin" /> Downloading {install.kind === 'turbo' ? 'the transcription model' : 'the NVIDIA runtime'}… {progress}% <button type="button" className="text-button" onClick={() => invoke('cancelModelInstall')}><X size={13} /> Cancel</button></div>}
    {install?.error && <p className="field-error">{install.error}</p>}
    {!install && canTurbo && <button type="button" className="button primary compact" disabled={busy} onClick={() => invoke('installTranscriptionModel', { kind: 'turbo' })}><Download size={14} /> Download the more accurate model ({gb(hardware.turboBytes, '1.6 GB')})</button>}
    {!install && canCuda && <button type="button" className="button compact" disabled={busy} onClick={() => invoke('installTranscriptionModel', { kind: 'cuda' })}><Download size={14} /> Use my NVIDIA GPU (download {gb(hardware.cudaBytes, '1.2 GB')})</button>}
    <p className="tier-privacy">Downloads are one-time, public and checked before use. Your audio and transcripts never leave this PC.</p>
  </div>;
}
