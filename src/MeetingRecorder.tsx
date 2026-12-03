import { useEffect, useRef, useState } from 'react';
import { CircleAlert, Mic, MicOff, MonitorSpeaker, Square, X } from 'lucide-react';
import './meeting.css';

// "Record this PC": captures what other apps play (Windows loopback: Google
// Meet in a browser, WebEx, Zoom, Teams…) and, optionally, the microphone.
// Left channel = microphone ("You"), right channel = other apps ("Others").
// Audio is sent to the desktop app every 2 s, which keeps it in memory and
// seals encrypted 5-minute parts; nothing unencrypted is written to disk.

type Bridge = { request(method: string, args?: Record<string, unknown>): Promise<unknown> };
export type MeetingState = { active: boolean; startedAt?: string; seconds?: number; parts?: number; microphone?: boolean; queued?: number };

const RATE = 16000;
const SEND_EVERY_FRAMES = RATE * 2;

function base64(bytes: Uint8Array) {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

class PcCapture {
  private streams: MediaStream[] = [];
  private context: AudioContext | null = null;
  private pending: Int16Array[] = [];
  private frames = 0;
  private sending: Promise<unknown> = Promise.resolve();
  recordingId = '';

  async start(bridge: Bridge, recordingId: string, microphone: boolean) {
    this.recordingId = recordingId;
    // Chromium shares PC audio only together with a screen; the video is stopped at once.
    const display = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
    this.streams.push(display);
    display.getVideoTracks().forEach(track => track.stop());
    if (!display.getAudioTracks().length) throw new Error('Windows did not share the PC audio.');
    const mic = microphone ? await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }) : null;
    if (mic) this.streams.push(mic);
    const context = this.context = new AudioContext({ sampleRate: RATE });
    const merger = context.createChannelMerger(2);
    const mono = (stream: MediaStream, channel: number) => {
      const source = context.createMediaStreamSource(stream);
      const down = context.createGain();  // mixes the source down to one channel
      down.channelCount = 1; down.channelCountMode = 'explicit'; down.channelInterpretation = 'speakers';
      source.connect(down); down.connect(merger, 0, channel);
    };
    if (mic) mono(mic, 0);
    mono(new MediaStream(display.getAudioTracks()), 1);
    const processor = context.createScriptProcessor(4096, 2, 2);
    const silent = context.createGain(); silent.gain.value = 0;  // never play anything back
    merger.connect(processor); processor.connect(silent); silent.connect(context.destination);
    processor.onaudioprocess = event => {
      const left = event.inputBuffer.getChannelData(0), right = event.inputBuffer.getChannelData(1);
      const out = new Int16Array(left.length * 2);
      for (let i = 0; i < left.length; i++) {
        out[2 * i] = Math.max(-1, Math.min(1, left[i])) * 0x7fff;
        out[2 * i + 1] = Math.max(-1, Math.min(1, right[i])) * 0x7fff;
      }
      this.pending.push(out); this.frames += left.length;
      if (this.frames >= SEND_EVERY_FRAMES) this.flush(bridge);
    };
    // If Windows stops sharing (another app, a device change), stop cleanly.
    display.getAudioTracks()[0].addEventListener('ended', () => void bridge.request('stopMeeting').catch(() => {}));
  }

  private flush(bridge: Bridge) {
    if (!this.pending.length) return this.sending;
    const length = this.pending.reduce((n, a) => n + a.length, 0), all = new Int16Array(length);
    let at = 0; for (const a of this.pending) { all.set(a, at); at += a.length; }
    this.pending = []; this.frames = 0;
    const pcm = base64(new Uint8Array(all.buffer)), recordingId = this.recordingId;
    // In order: the desktop app appends chunks exactly as they arrive.
    this.sending = this.sending.then(() => bridge.request('meetingChunk', { recordingId, pcm })).catch(() => {});
    return this.sending;
  }

  async stop(bridge: Bridge | null) {
    if (bridge) await this.flush(bridge);
    for (const stream of this.streams) stream.getTracks().forEach(track => track.stop());
    this.streams = [];
    try { await this.context?.close(); } catch { /* already closed */ }
    this.context = null; this.recordingId = '';
  }
}

const capture = new PcCapture();

// Start/stop Record this PC (the button, and auto-record for calendar meetings).
export async function startPcRecording(bridge: Bridge, { microphone = true, title = '', eventId = '' }: { microphone?: boolean; title?: string; eventId?: string } = {}) {
  const result = await bridge.request('startMeeting', { microphone, ...(title ? { title } : {}), ...(eventId ? { eventId } : {}) }) as { recordingId?: string };
  if (!result?.recordingId) throw new Error('Recording could not start.');
  try { await capture.start(bridge, result.recordingId, microphone); }
  catch (error) {
    await capture.stop(null); await bridge.request('stopMeeting').catch(() => {});
    throw new Error(error instanceof DOMException && error.name === 'NotAllowedError' ? 'Windows did not allow capturing the PC audio or microphone.' : (error as Error)?.message || 'Recording could not start.');
  }
}
export async function stopPcRecording(bridge: Bridge) {
  await capture.stop(bridge);
  await bridge.request('stopMeeting');
}

function clock(seconds: number) {
  const h = Math.floor(seconds / 3600), m = Math.floor(seconds / 60) % 60, s = Math.floor(seconds % 60);
  return `${h ? `${h}:` : ''}${String(m).padStart(h ? 2 : 1, '0')}:${String(s).padStart(2, '0')}`;
}

export function MeetingRecorder({ meeting, bridge, onError }: { meeting?: MeetingState; bridge?: Bridge; onError: (message: string) => void }) {
  const [asking, setAsking] = useState(false);
  const [microphone, setMicrophone] = useState(true);
  const [starting, setStarting] = useState(false);
  const [now, setNow] = useState(Date.now());
  const active = !!meeting?.active;
  const wasActive = useRef(false);

  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);

  // Stopped by the desktop app (Windows suspend, app closing): release the devices.
  useEffect(() => {
    if (wasActive.current && !active && capture.recordingId) void capture.stop(null);
    wasActive.current = active;
  }, [active]);

  const start = async () => {
    if (!bridge) return;
    setStarting(true); setAsking(false);
    try {
      await startPcRecording(bridge, { microphone });
    } catch (error) { onError((error as Error)?.message || 'Recording could not start.'); }
    finally { setStarting(false); }
  };

  const stop = async () => {
    if (!bridge) return;
    try { await stopPcRecording(bridge); } catch (error) { onError((error as Error)?.message || 'The recording could not be saved.'); }
  };

  const elapsed = active && meeting?.startedAt ? Math.max(0, (now - Date.parse(meeting.startedAt)) / 1000) : 0;
  return <>
    {active
      ? <div className="meeting-live" role="status"><span className="meeting-dot" /><strong>Recording this PC</strong><span className="meeting-clock">{clock(elapsed)}</span>{meeting?.microphone ? <Mic size={14} aria-label="Microphone on" /> : <MicOff size={14} aria-label="Microphone off" />}<button className="button compact danger" onClick={() => void stop()}><Square size={13} /> Stop</button></div>
      : <button className="button" disabled={!bridge || starting} onClick={() => setAsking(true)}><MonitorSpeaker size={17} /> {starting ? 'Starting…' : 'Record this PC'}</button>}
    {asking && <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) setAsking(false); }}>
      <div className="modal meeting-modal" role="dialog" aria-modal="true" aria-labelledby="meeting-title">
        <div className="modal-heading"><h2 id="meeting-title">Record this PC</h2><button className="icon-button" aria-label="Close dialog" onClick={() => setAsking(false)}><X size={20} /></button></div>
        <p className="dialog-description">Records what your PC plays (a Google Meet, WebEx, Zoom or Teams call, a video…) and, if you choose, your microphone. The transcript marks each line as <strong>You</strong> (microphone) or <strong>Others</strong> (the PC). Audio is encrypted on this PC and never sent anywhere.</p>
        <div className="meeting-options">
          <label className="check-row"><input type="checkbox" checked disabled /> All PC audio (every app that plays sound)</label>
          <label className="check-row"><input type="checkbox" checked={microphone} onChange={e => setMicrophone(e.target.checked)} /> My microphone</label>
        </div>
        <div className="inline-warning"><CircleAlert size={16} /><div><strong>Tell everyone on the call that they are being recorded.</strong> Recording laws differ by place, and many require everyone's consent.</div></div>
        <p className="meeting-note">Windows may ask which screen to share: that is only how it shares PC audio. No video is recorded.</p>
        <div className="modal-footer"><button className="button" onClick={() => setAsking(false)}>Cancel</button><button className="button primary" onClick={() => void start()}><MonitorSpeaker size={16} /> Start recording</button></div>
      </div>
    </div>}
  </>;
}
