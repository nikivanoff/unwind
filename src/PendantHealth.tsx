import { copyText } from './clipboard';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Activity, BatteryCharging, BatteryFull, BatteryLow, BatteryMedium, ChevronLeft, ChevronRight, CircleAlert, Copy, LoaderCircle, Mic, Power, RefreshCw, ScrollText, Search, Thermometer, X } from 'lucide-react';
import { LEVEL_BADGES, LEVEL_FILTERS, backfillRevision, backfillText, batteryChart, batteryChartGap, chargeLevel, chargingText, copySupportExcerpt, dayTitle, durationText, hourLabel, latestBattery, parseLogLevel, ranForText, readingTime, recordingTimeline, restartBadge, restartList, segmentStyle, splitLogLine, temperatureText, temperatureWarning, timelineDays, voltageText } from './health';
import type { AudioSpan, BackfillProgress, UsbSample, BatterySample, LogLevel, LogLine, RecordingSample, ResetEntry } from './health';
import './health.css';

type Bridge = { request(method: string, args?: Record<string, unknown>): Promise<unknown> };
type Series = { battery?: BatterySample[]; usb?: UsbSample[]; resets?: ResetEntry[]; recording?: RecordingSample[] };
type TelemetryResult = { series: Series; logs: { lines: LogLine[]; total: number; nextCursor: number | null }; counts?: Record<string, number> };

const LOG_PAGE = 100;
const MAX_SHOWN_LOGS = 2000; // older lines stay in the store; the list stops growing past this
const RESTARTS_SHOWN = 12;
const NO_AUDIO: AudioSpan[] = [];

function BatteryIcon({ level, charging }: { level: number | null; charging: boolean }) {
  if (charging) return <BatteryCharging size={22} />;
  if (level === null) return <BatteryMedium size={22} />;
  return level >= 80 ? <BatteryFull size={22} /> : level >= 30 ? <BatteryMedium size={22} /> : <BatteryLow size={22} />;
}

// What reloads what: backfill progress refetches the charts as older reports arrive, but the firmware log only when
// the backfill starts or ends, so pages loaded with "Show older lines" are not thrown away every few seconds.
export function healthRevisions(revision: unknown, refresh: number, backfill: BackfillProgress | null | undefined) {
  const base = `${String(revision)}|${refresh}`;
  return { series: `${base}|${backfillRevision(backfill)}`, logs: `${base}|${backfill ? 'backfill' : 'idle'}` };
}

// Battery, restarts, recording timeline and firmware log lines the pendant wrote into its stored pages. Read-only:
// it only calls getTelemetry, which never touches recordings or the pendant.
export function PendantHealth({ bridge, audio = NO_AUDIO, revision, initial = null, backfill = null }: { bridge?: Bridge; audio?: AudioSpan[]; revision: unknown; initial?: TelemetryResult | null; backfill?: BackfillProgress | null }) {
  const [data, setData] = useState<TelemetryResult | null>(initial);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const revisions = healthRevisions(revision, refresh, backfill);
  useEffect(() => {
    if (!bridge) return;
    let active = true;
    bridge.request('getTelemetry', { series: ['battery', 'usb', 'resets', 'recording'], sampleLimit: 5000, logLimit: 1 })
      .then(r => { if (active) { setData(r as TelemetryResult); setError(''); } })
      .catch(e => { if (active) setError(e instanceof Error ? e.message : 'Pendant health could not be read.'); });
    return () => { active = false; };
  }, [bridge, revisions.series]);

  const battery = data?.series.battery || [];
  const usb = data?.series.usb || [];
  const resets = data?.series.resets || [];
  const recording = data?.series.recording || [];
  const hasAny = !!data && (battery.length > 0 || resets.length > 0 || recording.length > 0 || Object.values(data.counts || {}).some(n => typeof n === 'number' && n > 0));

  return <div className="health">
    <div className="page-heading"><div><div className="eyebrow">FROM YOUR PENDANT’S OWN STATUS REPORTS</div><h1>Pendant health<span className="heading-dot">.</span></h1><p>Battery, restarts, and when your pendant was listening, read from the pages copied to this computer.</p></div><button className="button" onClick={() => setRefresh(n => n + 1)} disabled={!bridge}><RefreshCw size={16} /> Refresh</button></div>
    {error && <div className="lifelog-error" role="alert">{error}</div>}
    {backfill && <p className="health-muted health-backfill" role="status">{!backfill.paused && <LoaderCircle size={14} className="spin" />} {backfillText(backfill)}</p>}
    {!data && !error && <div className="lifelog-empty"><LoaderCircle size={24} className="spin" /><p>Reading pendant health…</p></div>}
    {data && !hasAny && <div className="lifelog-empty health-empty"><Activity size={30} /><h2>Sync your pendant to see its health</h2><p>Each copy from your pendant also brings its battery readings, restarts, and status logs. They appear here after the next sync.</p></div>}
    {hasAny && <>
      <div className="health-grid"><BatteryCard samples={battery} usb={usb} /><RestartsCard resets={resets} /></div>
      <RecordingCard samples={recording} audio={audio} />
      <LogCard bridge={bridge} revision={revisions.logs} />
    </>}
  </div>;
}

export function BatteryCard({ samples, usb = [] }: { samples: BatterySample[]; usb?: UsbSample[] }) {
  const latest = latestBattery(samples);
  const power = chargingText(latest, usb);
  const level = chargeLevel(latest?.soc);
  const chart = useMemo(() => batteryChart(samples, { width: 640, height: 170 }), [samples]);
  const warning = temperatureWarning(latest);
  const temperature = temperatureText(latest?.temperature);
  const voltage = voltageText(latest?.voltageMv);
  return <section className="surface health-card" aria-labelledby="health-battery">
    <div className="section-heading"><div><BatteryIcon level={level} charging={latest?.state === 'charging'} /><h2 id="health-battery">Battery</h2></div></div>
    {!latest ? <p className="health-muted">No battery readings yet. Sync your pendant to see its charge.</p> : <>
      <div className="battery-now"><strong>{level === null ? '—' : `${level}%`}</strong><div>{power && <span>{power}</span>}<span className="health-muted">Last reading: {readingTime(latest.epochMs)}</span></div></div>
      <dl className="health-facts">{temperature && <div><dt>Temperature</dt><dd>{temperature}</dd></div>}{voltage && <div><dt>Voltage</dt><dd>{voltage}</dd></div>}</dl>
      {warning && <div className="inline-warning health-warning" role="status"><Thermometer size={16} />{warning}</div>}
      {chart ? <figure className="battery-chart"><svg viewBox={`0 0 ${chart.width} ${chart.height}`} role="img" aria-label={`Battery charge over the 7 days to ${readingTime(chart.endMs)}, ${chart.points} readings`}>
        {chart.yTicks.map(t => <g key={t.label}><line x1={36} x2={chart.width - 8} y1={t.y} y2={t.y} className="grid" /><text x={30} y={t.y + 4} textAnchor="end">{t.label}</text></g>)}
        {chart.xTicks.map(t => <g key={t.x}><line x1={t.x} x2={t.x} y1={8} y2={chart.height - 22} className="grid day" /><text x={t.anchor === 'end' ? t.x - 3 : t.x + 3} y={chart.height - 6} textAnchor={t.anchor}>{t.label}</text></g>)}
        {chart.paths.map((d, i) => <path key={i} d={d} className="charge" />)}
        {chart.dots.map((p, i) => <circle key={i} cx={p.x} cy={p.y} r={2.5} className="charge-dot" />)}
      </svg><figcaption>Charge over the last 7 days of readings. Breaks in the line are times with no readings.</figcaption></figure> : <p className="health-muted">{batteryChartGap(samples)}</p>}
    </>}
  </section>;
}

export function RestartsCard({ resets }: { resets: ResetEntry[] }) {
  const [all, setAll] = useState(false);
  const list = useMemo(() => restartList(resets), [resets]);
  const badge = restartBadge(list);
  const shown = all ? list : list.slice(0, RESTARTS_SHOWN);
  return <section className="surface health-card" aria-labelledby="health-restarts">
    <div className="section-heading"><div><Power size={19} /><h2 id="health-restarts">Restarts</h2></div>{badge && <span className={`badge ${badge.tone}`}>{badge.label}</span>}</div>
    {!list.length ? <p className="health-muted">No restarts recorded yet.</p> : <ul className="restart-list">{shown.map(r => <li key={r.key} className={r.abnormal || r.unknown ? 'abnormal' : ''} title={r.detail}>
      {(r.abnormal || r.unknown) && <CircleAlert size={15} aria-label={r.abnormal ? 'Unexpected restart' : 'Unexplained restart'} />}
      <div><strong>{r.label}</strong><span>{r.at === null ? 'Before the pendant’s clock was set' : readingTime(r.at)}{r.ranFor ? ` · ${ranForText(r.ranFor)}` : ''}</span>{(r.abnormal || r.unknown) && <p>{r.detail}</p>}</div>
    </li>)}</ul>}
    {list.length > RESTARTS_SHOWN && <button className="text-button" onClick={() => setAll(v => !v)}>{all ? 'Show fewer' : `Show all ${list.length}`}</button>}
  </section>;
}

export function RecordingCard({ samples, audio = NO_AUDIO, now }: { samples: RecordingSample[]; audio?: AudioSpan[]; now?: number }) {
  const days = useMemo(() => timelineDays(samples, audio), [samples, audio]);
  const [day, setDay] = useState<string | null>(null);
  const current = day && days.includes(day) ? day : days[0] ?? null;
  const index = current ? days.indexOf(current) : -1;
  const timeline = useMemo(() => current ? recordingTimeline(samples, current, { audio, now: now ?? Date.now() }) : null, [samples, audio, current, now]);
  const time = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const hours = [0, 6, 12, 18, 24];
  return <section className="surface health-card" aria-labelledby="health-recording">
    <div className="section-heading"><div><Mic size={19} /><h2 id="health-recording">Listening and recording</h2></div>
      {current && <div className="health-daypicker"><button className="icon-button" aria-label="Earlier day" disabled={index >= days.length - 1} onClick={() => setDay(days[index + 1])}><ChevronLeft size={16} /></button><span>{dayTitle(current)}</span><button className="icon-button" aria-label="Later day" disabled={index <= 0} onClick={() => setDay(days[index - 1])}><ChevronRight size={16} /></button></div>}</div>
    {!timeline ? <p className="health-muted">{samples.length ? 'The pendant’s clock was not set when it sent these status reports, so they cannot be placed on a day yet. They appear here once a sync sets its clock.' : 'No recording status yet. After a sync this shows when the pendant was listening or recording, so you can see why there is no audio at a time.'}</p> : <>
      <div className="timeline-track" role="img" aria-label={`${dayTitle(current!)}: recording ${durationText(timeline.totals.recording) || 'none'}, listening ${durationText(timeline.totals.listening) || 'none'}`}>
        {timeline.segments.map(s => <span key={s.start} className={`timeline-seg ${s.state}`} style={segmentStyle(s, timeline.dayStart, timeline.dayEnd)} title={`${s.label}: ${time(s.start)} – ${time(s.end)}`} />)}
      </div>
      <div className="timeline-track audio-track" role="img" aria-label={`${dayTitle(current!)}: audio saved ${durationText(timeline.audioTotal) || 'none'}`}>
        {timeline.audio.map(s => <span key={s.start} className="timeline-seg audio" style={segmentStyle(s, timeline.dayStart, timeline.dayEnd)} title={`Audio saved: ${time(s.start)} – ${time(s.end)}`} />)}
      </div>
      <div className="timeline-hours">{hours.map(h => <span key={h} style={{ left: `${(h / 24) * 100}%` }}>{hourLabel(h)}</span>)}</div>
      <ul className="timeline-legend">
        <li><span className="swatch recording" />Recording {durationText(timeline.totals.recording) && <em>{durationText(timeline.totals.recording)}</em>}</li>
        <li><span className="swatch listening" />Listening for speech {durationText(timeline.totals.listening) && <em>{durationText(timeline.totals.listening)}</em>}</li>
        <li><span className="swatch not_recording" />Not recording {durationText(timeline.totals.not_recording) && <em>{durationText(timeline.totals.not_recording)}</em>}</li>
        {timeline.totals.unknown > 0 && <li><span className="swatch unknown" />Status this app does not recognise <em>{durationText(timeline.totals.unknown)}</em></li>}
        <li><span className="swatch none" />No status report</li>
        <li><span className="swatch audio" />Audio saved {durationText(timeline.audioTotal) && <em>{durationText(timeline.audioTotal)}</em>}</li>
      </ul>
      <p className="health-muted">The top row is what the pendant reported; the bottom row is audio on this computer. While listening, the pendant waits for speech and saves no audio. It sends status reports only now and then, so a blank stretch on the top row with audio below it was still recorded.</p>
    </>}
  </section>;
}

function LogCard({ bridge, revision }: { bridge?: Bridge; revision: string }) {
  const [text, setText] = useState('');
  const [filter, setFilter] = useState('');
  const [level, setLevel] = useState<'' | LogLevel>('');
  const [lines, setLines] = useState<LogLine[]>([]);
  const [total, setTotal] = useState(0);
  const [cursor, setCursor] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState('');
  const seq = useRef(0);
  useEffect(() => { const t = setTimeout(() => setFilter(text.trim()), 250); return () => clearTimeout(t); }, [text]);
  const args = (extra: Record<string, unknown>) => ({ series: [], sampleLimit: 0, logLimit: LOG_PAGE, ...(filter ? { filter } : {}), ...(level ? { level } : {}), ...extra });
  useEffect(() => {
    if (!bridge) return;
    const id = ++seq.current;
    setLoading(true);
    bridge.request('getTelemetry', args({ logCursor: 0 })).then(r => {
      if (id !== seq.current) return;
      const logs = (r as TelemetryResult).logs;
      setLines(logs.lines || []); setTotal(logs.total || 0); setCursor(logs.nextCursor ?? null); setError('');
    }).catch(e => { if (id === seq.current) setError(e instanceof Error ? e.message : 'Firmware log lines could not be read.'); }).finally(() => { if (id === seq.current) setLoading(false); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bridge, filter, level, revision]);
  async function more() {
    if (!bridge || cursor === null) return;
    const id = ++seq.current;
    setLoading(true);
    try {
      const logs = ((await bridge.request('getTelemetry', args({ logCursor: cursor }))) as TelemetryResult).logs;
      if (id !== seq.current) return;
      setLines(prev => [...prev, ...(logs.lines || [])].slice(0, MAX_SHOWN_LOGS)); setCursor(logs.nextCursor ?? null);
    } catch (e) { if (id === seq.current) setError(e instanceof Error ? e.message : 'Older log lines could not be read.'); }
    finally { if (id === seq.current) setLoading(false); }
  }
  async function copy() {
    if (!bridge) return;
    setCopied(await copySupportExcerpt((method, args) => bridge.request(method, args), text => copyText(text)));
    setTimeout(() => setCopied(''), 4000);
  }
  const canMore = cursor !== null && lines.length < MAX_SHOWN_LOGS;
  return <section className="surface health-card" aria-labelledby="health-log">
    <div className="section-heading"><div><ScrollText size={19} /><h2 id="health-log">Firmware log</h2></div><button className="button compact" onClick={() => void copy()} disabled={!bridge}><Copy size={14} /> Copy for support</button></div>
    <p className="health-muted health-note">Bluetooth addresses and long codes are hidden before log lines are saved; other text, such as the pendant’s name, is copied as written.{copied && <strong role="status"> {copied}</strong>}</p>
    <div className="log-toolbar">
      <label className="search-field"><Search size={16} /><input aria-label="Filter log lines" placeholder="Filter log lines…" maxLength={200} value={text} onChange={e => setText(e.target.value)} />{text && <button className="icon-button" aria-label="Clear filter" onClick={() => setText('')}><X size={14} /></button>}</label>
      <select aria-label="Log level" value={level} onChange={e => setLevel(e.target.value as '' | LogLevel)}>{LEVEL_FILTERS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}</select>
      <span className="health-muted">{loading ? <LoaderCircle size={14} className="spin" /> : `${total.toLocaleString()} ${total === 1 ? 'line' : 'lines'} · newest first`}</span>
    </div>
    {error && <div className="lifelog-error" role="alert">{error}</div>}
    {!lines.length && !loading ? <p className="health-muted">{filter || level ? 'No log lines match this filter.' : 'No firmware log lines yet.'}</p> : <ol className="log-list">{lines.map((entry, i) => {
      const lvl = parseLogLevel(entry.line, entry.level);
      const parts = splitLogLine(entry.line);
      return <li key={entry.id ?? `i${i}`}><span className={`badge ${lvl ? LEVEL_BADGES[lvl].tone : ''}`}>{lvl ? LEVEL_BADGES[lvl].label : 'Log'}</span><time>{entry.epochMs !== null ? readingTime(entry.epochMs) : parts.uptime ? `Up ${parts.uptime}` : ''}</time><code>{parts.module && <b>{parts.module}</b>}{parts.message}</code></li>;
    })}</ol>}
    {canMore && <button className="text-button" disabled={loading} onClick={() => void more()}>Show older lines</button>}
    {cursor !== null && lines.length >= MAX_SHOWN_LOGS && <p className="health-muted">Showing the newest {MAX_SHOWN_LOGS.toLocaleString()} lines. Use the filter to find older ones.</p>}
  </section>;
}
