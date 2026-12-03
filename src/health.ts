// Pure helpers for the Pendant health page (src/PendantHealth.tsx); tests/test_ui_helpers.cjs runs them under node.
// Input is the worker's read_telemetry result (worker/telemetry.py): every entry carries epochMs (wall clock, or
// null when the pendant's clock was not set yet), uptimeMs and pageIndex. Log lines arrive already cleaned and
// address-redacted; the support excerpt redacts again defensively before anything reaches the clipboard.

export type Stamp = { epochMs: number | null; uptimeMs?: number | null; pageIndex?: number | null };
export type BatterySample = Stamp & { soc?: number | null; voltageMv?: number | null; currentMa?: number | null; temperature?: number | null; state?: string | number | null; usb?: string | number | null; overTemperature?: boolean; underTemperature?: boolean };
/** UsbStatus chunk (Chunk field 7): the pendant's own report of USB power, 'connected' or 'disconnected'. */
export type UsbSample = Stamp & { state?: string | number | null };
export type ResetEntry = Stamp & { resetSource?: string | number | null; bootMs?: number; sinceBootMs?: number | null; lastSinceBootMs?: number | null };
export type RecordingSample = Stamp & { state?: string | number | null; source?: string | number | null; vadLevel?: number | null };
export type LogLine = Stamp & { id?: number; level?: string | null; line: string };
export type LogLevel = 'error' | 'warning' | 'info' | 'debug';
/** Main's progress reading older kept sources for telemetry (null when idle). */
export type BackfillProgress = { scanned: number; total: number; paused: boolean };
const count = (n: number) => n.toLocaleString('en-US');
export function backfillText(p: BackfillProgress | null | undefined) {
  if (!p) return '';
  const of = p.total > 0 ? ` ${count(Math.min(p.scanned, p.total))} of ${count(p.total)}` : '';
  return p.paused ? `Reading older pendant reports:${of} read so far; the rest are read when the current copy or check finishes.` : `Reading older pendant reports…${of}`;
}
/** Changes every few sources (and when the backfill pauses or ends), so the Health page refetches as history arrives. */
export function backfillRevision(p: BackfillProgress | null | undefined) {
  return p ? `${Math.floor(p.scanned / 5)}${p.paused ? 'p' : ''}` : 'idle';
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const clocked = <T extends Stamp>(entry: T) => finite(entry.epochMs);

// ---- time ------------------------------------------------------------------------------------------------------

const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
// "Today, 3:04 PM", "Yesterday, 9:10 AM", "Nov 20, 3:04 PM" (the year only when it is not the current one).
export function readingTime(ms: number | null | undefined, now = Date.now()) {
  if (!finite(ms)) return 'Time unknown';
  const key = dayKey(ms), today = dayKey(now), yesterday = dayKey(dayBounds(today)[0] - 1);
  if (key === today) return `Today, ${clock(ms)}`;
  if (key === yesterday) return `Yesterday, ${clock(ms)}`;
  const d = new Date(ms);
  return `${d.toLocaleDateString([], { month: 'short', day: 'numeric', year: d.getFullYear() === new Date(now).getFullYear() ? undefined : 'numeric' })}, ${clock(ms)}`;
}
// "3 days", "5 hr 12 min", "40 min", "under a minute".
export function durationText(ms: number | null | undefined) {
  if (!finite(ms) || ms <= 0) return '';
  if (ms < 60_000) return 'under a minute';
  const minutes = Math.floor(ms / 60_000), hours = Math.floor(minutes / 60), days = Math.floor(hours / 24);
  if (days >= 2) return `${days} days`;
  if (hours >= 1) return `${hours} hr${minutes % 60 ? ` ${minutes % 60} min` : ''}`;
  return `${minutes} min`;
}
// Local calendar day "YYYY-MM-DD" and its [start, end) in ms (DST-safe: built from local dates, not +24 h).
export function dayKey(ms: number) { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
export function dayBounds(key: string): [number, number] {
  const [y, m, d] = key.split('-').map(Number);
  return [new Date(y, m - 1, d).getTime(), new Date(y, m - 1, d + 1).getTime()];
}
export function dayTitle(key: string, now = Date.now()) {
  const today = dayKey(now);
  if (key === today) return 'Today';
  if (key === dayKey(dayBounds(today)[0] - 1)) return 'Yesterday';
  const start = dayBounds(key)[0];
  return new Date(start).toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric', year: new Date(start).getFullYear() === new Date(now).getFullYear() ? undefined : 'numeric' });
}
// Days (newest first) that hold at least one clocked sample.
export function daysWithData(entries: Stamp[]) {
  return [...new Set(entries.filter(clocked).map(e => dayKey(e.epochMs as number)))].sort().reverse();
}

// ---- battery ---------------------------------------------------------------------------------------------------

// The newest battery reading that has a charge level (falls back to the newest reading of any kind).
export function latestBattery(samples: BatterySample[]) {
  const ordered = samples.filter(s => s && typeof s === 'object');
  for (let i = ordered.length - 1; i >= 0; i--) if (finite(ordered[i].soc)) return ordered[i];
  return ordered.at(-1) ?? null;
}
export function chargeLevel(soc: unknown) { return finite(soc) ? Math.max(0, Math.min(100, Math.round(soc))) : null; }
// A UsbStatus report older than the battery reading by more than this says nothing about it: the pendant may
// report USB only on changes, and the change after the report may never have been copied.
export const USB_REPORT_MAX_AGE_MS = HOUR;
function stale(report: Stamp, sample: Stamp) {
  return clocked(report) && clocked(sample) && (sample.epochMs as number) - (report.epochMs as number) > USB_REPORT_MAX_AGE_MS;
}
// The pendant's newest USB power report: a recent UsbStatus chunk, or a battery reading that says USB is connected.
// Protobuf omits zero values, so a battery reading's 'discharging'/'disconnected' may only mean the field was
// left out; it is never taken as proof of running on battery. Only a UsbStatus report can say 'disconnected'.
function usbPower(sample: Pick<BatterySample, 'usb'> & Stamp, usb: UsbSample[]): boolean | null {
  const latest = [...usb].reverse().find(u => u && (u.state === 'connected' || u.state === 'disconnected')) ?? null;
  const report = latest && !stale(latest, sample) ? latest : null;
  if (sample.usb === 'connected' && (!report || !newer(report, sample))) return true;
  return report ? report.state === 'connected' : null;
}
function newer(a: Stamp, b: Stamp) {
  if (clocked(a) && clocked(b)) return (a.epochMs as number) > (b.epochMs as number);
  return finite(a.pageIndex) && finite(b.pageIndex) && a.pageIndex > b.pageIndex;
}
/** Power state in plain words, or null when the pendant has not said (never a guessed 'On battery'). */
export function chargingText(sample: (Pick<BatterySample, 'state' | 'usb' | 'soc'> & Partial<Stamp>) | null, usb: UsbSample[] = []): string | null {
  if (!sample) return null;
  if (sample.state === 'charging') return 'Charging';
  const stamp = { epochMs: sample.epochMs ?? null, pageIndex: sample.pageIndex ?? null };
  const power = usbPower({ ...stamp, usb: sample.usb }, usb);
  if (sample.state === 'full') return power === true ? 'Charged · on USB power' : 'Fully charged';
  if (sample.state === 'discharging') {
    if (power === true) return finite(sample.soc) && sample.soc >= 99 ? 'Charged · on USB power' : 'Plugged in, not charging';
    return power === false ? 'On battery' : null;
  }
  return null;
}
// Shown only when the reading is a plausible Celsius value; the firmware's own flags decide the warning.
export function temperatureText(value: unknown) { return finite(value) && value >= -40 && value <= 100 ? `${Math.round(value)} °C` : null; }
export function temperatureWarning(sample: Pick<BatterySample, 'overTemperature' | 'underTemperature'> | null) {
  if (sample?.overTemperature === true) return 'The pendant reported it is too hot to charge or run normally. Move it somewhere cooler, out of direct sun.';
  if (sample?.underTemperature === true) return 'The pendant reported it is too cold to charge or run normally. Let it warm up to room temperature.';
  return null;
}
// Why there is no chart: no reading had a working clock, or the clocked readings carried no charge level.
export function batteryChartGap(samples: BatterySample[]) {
  return samples.some(s => s && clocked(s)) ? 'These readings did not include a charge level, so there is nothing to chart yet.' : 'The pendant’s clock was not set for these readings, so they cannot be placed on a chart.';
}
export function voltageText(mv: unknown) { return finite(mv) && mv > 0 ? `${(mv / 1000).toFixed(2)} V` : null; }

const TICK_LABEL_PX = 40;
export type BatteryChart = { width: number; height: number; startMs: number; endMs: number; paths: string[]; dots: { x: number; y: number }[]; xTicks: { x: number; label: string; anchor: 'start' | 'end' }[]; yTicks: { y: number; label: string }[]; points: number };
// Charge (0-100 %) over the `days` before the newest clocked reading, as SVG path data. Readings more than
// `gapMs` apart are not joined (the pendant was off or not copied then), so a gap never looks like a slope.
export function batteryChart(samples: BatterySample[], { width = 640, height = 160, days = 7, gapMs = 3 * HOUR, pad = { left: 36, right: 8, top: 8, bottom: 22 } } = {}): BatteryChart | null {
  const points = samples.filter(s => clocked(s) && finite(s.soc)).map(s => ({ t: s.epochMs as number, v: chargeLevel(s.soc) as number })).sort((a, b) => a.t - b.t);
  if (!points.length) return null;
  const endMs = points.at(-1)!.t, startMs = endMs - days * DAY;
  const inRange = points.filter(p => p.t >= startMs);
  const plotW = width - pad.left - pad.right, plotH = height - pad.top - pad.bottom;
  const x = (t: number) => Math.round((pad.left + ((t - startMs) / (endMs - startMs || 1)) * plotW) * 10) / 10;
  const y = (v: number) => Math.round((pad.top + (1 - v / 100) * plotH) * 10) / 10;
  const paths: string[] = [], dots: { x: number; y: number }[] = [];
  let run: typeof inRange = [];
  const flush = () => {
    if (run.length === 1) dots.push({ x: x(run[0].t), y: y(run[0].v) });
    else if (run.length > 1) paths.push(run.map((p, i) => `${i ? 'L' : 'M'}${x(p.t)},${y(p.v)}`).join(' '));
    run = [];
  };
  for (const p of inRange) { if (run.length && p.t - run.at(-1)!.t > gapMs) flush(); run.push(p); }
  flush();
  const xTicks: BatteryChart['xTicks'] = [];
  const firstMidnight = dayBounds(dayKey(startMs))[1];
  // A day label normally starts just right of its tick; one too close to the right edge to fit (about 40 px at
  // the 10 px chart font) ends just left of it instead, so the newest day is never clipped by the SVG edge.
  for (let t = firstMidnight; t <= endMs; t = dayBounds(dayKey(t))[1]) {
    const at = x(t);
    xTicks.push({ x: at, label: new Date(t).toLocaleDateString([], { weekday: 'short', day: 'numeric' }), anchor: at + 3 + TICK_LABEL_PX > width ? 'end' : 'start' });
  }
  const yTicks = [100, 50, 0].map(v => ({ y: y(v), label: `${v}%` }));
  return { width, height, startMs, endMs, paths, dots, xTicks, yTicks, points: inRange.length };
}

// ---- restarts --------------------------------------------------------------------------------------------------

const RESETS: Record<string, { label: string; detail: string; abnormal: boolean }> = {
  power_on: { label: 'Power on', detail: 'The pendant was switched on or its battery was connected.', abnormal: false },
  brownout: { label: 'Low-power reset (brownout)', detail: 'The battery voltage dipped too low and the pendant restarted. Charge it fully; if this repeats, the battery may be wearing out.', abnormal: true },
  pin: { label: 'Pin reset', detail: 'The pendant was reset by its reset line (for example a long button hold or the charger).', abnormal: false },
  watchdog: { label: 'Watchdog reset (firmware froze)', detail: 'The firmware stopped responding and restarted itself. Recording may have stopped for a moment.', abnormal: true },
  wakeup_from_system_off: { label: 'Wake from sleep', detail: 'The pendant woke up from its deepest sleep.', abnormal: false },
  soft: { label: 'Soft reset', detail: 'The firmware restarted itself on purpose (for example after an update or a setting change).', abnormal: false },
  cpu_lock: { label: 'CPU lock', detail: 'The processor hit a fault it could not recover from and restarted. Recording may have stopped for a moment.', abnormal: true },
};
export function resetReason(source: unknown): { label: string; detail: string; abnormal: boolean; unknown: boolean } {
  if (typeof source === 'string' && RESETS[source]) return { ...RESETS[source], unknown: false };
  return { label: 'Unknown reason', detail: `The pendant reported a restart reason this app does not know${typeof source === 'number' ? ` (code ${source})` : ''}, so it cannot say whether this restart was expected.`, abnormal: false, unknown: true };
}
// The Restarts header: faults first, then restarts the app cannot explain; "all normal" only when every reason is known and expected.
export function restartBadge(list: { abnormal: boolean; unknown: boolean }[]) {
  if (!list.length) return null;
  const faults = list.filter(r => r.abnormal).length, unknown = list.filter(r => r.unknown).length;
  if (faults) return { label: `${faults} UNEXPECTED`, tone: 'amber' };
  if (unknown) return { label: `${unknown} UNEXPLAINED`, tone: 'amber' };
  return { label: 'ALL NORMAL', tone: 'mint' };
}
// How long a boot was seen running: the newest uptime it reported, so "at least".
export function ranForText(ms: number | null | undefined) {
  if (!finite(ms) || ms <= 0) return '';
  if (ms < 60_000) return `ran at least ${Math.max(1, Math.floor(ms / 1000))} sec`;
  return `ran at least ${durationText(ms)}`;
}
// When a boot started: the worker's bootMs, else a clocked sample minus its uptime; null before the clock was set.
export function restartTime(entry: ResetEntry) {
  if (finite(entry.bootMs)) return entry.bootMs;
  if (clocked(entry) && finite(entry.sinceBootMs) && entry.sinceBootMs <= (entry.epochMs as number)) return (entry.epochMs as number) - entry.sinceBootMs;
  return null;
}
export function restartList(resets: ResetEntry[]) {
  return resets.slice().reverse().map((entry, i) => {
    const reason = resetReason(entry.resetSource);
    return { key: `${entry.pageIndex ?? 'x'}-${entry.bootMs ?? entry.epochMs ?? i}-${i}`, at: restartTime(entry), ranFor: finite(entry.lastSinceBootMs) ? entry.lastSinceBootMs : null, ...reason };
  });
}

// ---- recording timeline ----------------------------------------------------------------------------------------

export function recordingLabel(state: unknown) {
  return state === 'recording' ? 'Recording' : state === 'listening' ? 'Listening for speech' : state === 'not_recording' ? 'Not recording' : 'Unknown';
}
export type TimelineSegment = { start: number; end: number; state: 'recording' | 'listening' | 'not_recording' | 'unknown'; label: string };
export type AudioSpan = { start: number; end: number };
// Wall-clock stretches of audio this computer holds, from the library's timed conversations (Limitless imports
// and approximate parts are left out: they say nothing exact about when this pendant recorded).
export function audioSpans(conversations: { imported?: boolean; approximate?: boolean; spans?: { start: number; duration: number; approximate?: boolean }[] }[] | null | undefined): AudioSpan[] {
  const out: AudioSpan[] = [];
  for (const c of conversations || []) {
    if (!c || c.imported || c.approximate) continue;
    for (const s of c.spans || []) if (s && !s.approximate && finite(s.start) && finite(s.duration) && s.duration > 0) out.push({ start: s.start, end: s.start + Math.round(s.duration * 1000) });
  }
  return out;
}
// Merged audio stretches clipped to [from, to).
function audioWithin(audio: AudioSpan[], from: number, to: number) {
  const parts = audio.filter(a => a && finite(a.start) && finite(a.end) && a.end > from && a.start < to).map(a => ({ start: Math.max(a.start, from), end: Math.min(a.end, to) })).sort((a, b) => a.start - b.start);
  const merged: AudioSpan[] = [];
  for (const p of parts) { const last = merged.at(-1); if (last && p.start <= last.end) last.end = Math.max(last.end, p.end); else merged.push({ ...p }); }
  return merged;
}
// What the pendant reported over one local day. Each status reading holds until the next one, but never longer
// than `holdMs`: past that there is no report, so the time shows as a gap ("no information") rather than a guess.
// `audio` (see audioSpans) comes back as its own row: status reports are sparse, so a stretch with no report can
// still hold saved audio, and the page shows that instead of suggesting the pendant was off.
export function recordingTimeline(samples: RecordingSample[], key: string, { holdMs = 15 * 60_000, now = Date.now(), audio = [] as AudioSpan[] } = {}) {
  const [dayStart, dayEnd] = dayBounds(key);
  const limit = Math.min(dayEnd, Math.max(dayStart, now));
  const points = samples.filter(clocked).map(s => ({ t: s.epochMs as number, state: (['recording', 'listening', 'not_recording'].includes(s.state as string) ? s.state : 'unknown') as TimelineSegment['state'] })).sort((a, b) => a.t - b.t);
  const segments: TimelineSegment[] = [];
  for (let i = 0; i < points.length; i++) {
    const p = points[i], next = points[i + 1];
    const start = Math.max(p.t, dayStart), end = Math.min(next ? next.t : Infinity, p.t + holdMs, limit);
    if (end <= start) continue;
    const last = segments.at(-1);
    if (last && last.state === p.state && last.end === start) last.end = end;
    else segments.push({ start, end, state: p.state, label: recordingLabel(p.state) });
  }
  const totals = { recording: 0, listening: 0, not_recording: 0, unknown: 0 };
  for (const s of segments) totals[s.state] += s.end - s.start;
  const audioSegments = audioWithin(audio, dayStart, dayEnd);
  const audioTotal = audioSegments.reduce((sum, s) => sum + s.end - s.start, 0);
  return { dayStart, dayEnd, segments, totals, covered: segments.reduce((sum, s) => sum + s.end - s.start, 0), audio: audioSegments, audioTotal };
}
// Days (newest first) with a clocked status report or saved audio.
export function timelineDays(samples: RecordingSample[], audio: AudioSpan[] = []) {
  const keys = new Set(daysWithData(samples));
  for (const a of audio) {
    if (!a || !finite(a.start) || !finite(a.end) || a.end <= a.start) continue;
    for (let k = dayKey(a.start), n = 0; n < 400; k = dayKey(dayBounds(k)[1]), n++) { keys.add(k); if (dayBounds(k)[1] >= a.end) break; }
  }
  return [...keys].sort().reverse();
}
// An hour-of-day axis label in the user's own clock format (12 or 24 hour).
export function hourLabel(hour: number) { return new Date(2000, 0, 1, hour % 24).toLocaleTimeString([], { hour: 'numeric' }); }
// Position of a segment on a 0-100 % track.
export function segmentStyle(segment: { start: number; end: number }, dayStart: number, dayEnd: number) {
  const span = dayEnd - dayStart || 1;
  return { left: `${((segment.start - dayStart) / span) * 100}%`, width: `${Math.max(0.15, ((segment.end - segment.start) / span) * 100)}%` };
}

// ---- firmware log ----------------------------------------------------------------------------------------------

const LEVEL_TOKENS: Record<string, LogLevel> = { err: 'error', wrn: 'warning', inf: 'info', dbg: 'debug' };
// The level from Zephyr's "<inf>" token (the worker also sends it; this covers entries without one).
export function parseLogLevel(line: string, given?: unknown): LogLevel | null {
  if (given === 'error' || given === 'warning' || given === 'info' || given === 'debug') return given;
  const m = /<(err|wrn|inf|dbg)>/.exec(line || '');
  return m ? LEVEL_TOKENS[m[1]] : null;
}
export const LEVEL_BADGES: Record<LogLevel, { label: string; tone: string }> = { error: { label: 'Error', tone: 'red' }, warning: { label: 'Warning', tone: 'amber' }, info: { label: 'Info', tone: 'blue' }, debug: { label: 'Debug', tone: '' } };
// Minimum-level choices the worker understands (read_telemetry `level`); '' shows every line, including lines
// with no level token (continuations of a longer message). There is no "debug and above": it would differ from
// "All lines" only by silently hiding those unlevelled lines.
export const LEVEL_FILTERS: { value: '' | LogLevel; label: string }[] = [
  { value: '', label: 'All lines' }, { value: 'info', label: 'Information, warnings and errors' }, { value: 'warning', label: 'Warnings and errors' }, { value: 'error', label: 'Errors only' },
];
// "[01:06:30.646,636] <inf> storage: Session num:169 started" -> uptime "01:06:30", module "storage", message.
export function splitLogLine(line: string) {
  const m = /^\[(\d+:\d{2}:\d{2})[.,\d]*\]\s*(?:<(?:err|wrn|inf|dbg)>\s*)?(?:([A-Za-z0-9_.-]+):\s+)?(.*)$/.exec(line || '');
  if (!m) return { uptime: null, module: null, message: (line || '').replace(/<(?:err|wrn|inf|dbg)>\s*/, '') };
  return { uptime: m[1], module: m[2] ?? null, message: m[3] };
}

// Addresses the worker already hid stay hidden; anything address-like that reaches here is hidden again.
const MAC = /[0-9A-Fa-f]{2}([:-])[0-9A-Fa-f]{2}(?:\1[0-9A-Fa-f]{2}){4}/g;
const LONG_HEX = /(?<![0-9A-Fa-f])(?:0[xX])?[0-9A-Fa-f]{13,}(?![0-9A-Fa-f])/g;
const BARE_MAC = /(?<![0-9A-Fa-f])(?:0[xX])?[0-9A-Fa-f]{12}(?![0-9A-Fa-f])/g;
// Same rules as worker/telemetry.py: six or more standalone hex pairs separated by a space, '.' or '_' (six with
// '.' or '_' are an address, the rest [hex]; a LOG_HEXDUMP double space between 8-byte groups stays in the run), and
// dotted Cisco-style addresses.
const SEPARATED_HEX = /(?<![0-9A-Za-z])[0-9A-Fa-f]{2}(?:( {1,2})[0-9A-Fa-f]{2}(?: {1,2}[0-9A-Fa-f]{2}){4,}|([._])[0-9A-Fa-f]{2}(?:\2[0-9A-Fa-f]{2}){4,})(?![0-9A-Za-z])/g;
const DOTTED_MAC = /(?<![0-9A-Za-z.])[0-9A-Fa-f]{4}\.[0-9A-Fa-f]{4}\.[0-9A-Fa-f]{4}(?![0-9A-Za-z.])/g;
export function redactAddresses(text: string) {
  return text.replace(MAC, '[address]')
    .replace(SEPARATED_HEX, (run: string, _space?: string, sep?: string) => (run.match(/[0-9A-Fa-f]{2}/g) ?? []).length === 6 && sep ? '[address]' : '[hex]')
    .replace(DOTTED_MAC, '[address]').replace(LONG_HEX, '[hex]').replace(BARE_MAC, '[address]');
}

export const SUPPORT_LINES = 300;
export const SUPPORT_CHARS = 64_000;
// A bounded plain-text excerpt of the newest lines (given newest first), oldest first like a log file.
export function supportExcerpt(lines: LogLine[], options: { maxLines?: number; maxChars?: number; now?: number } = {}) { return buildSupportExcerpt(lines, options).text; }
// The excerpt and how many lines it really holds (the character bound can stop it before maxLines).
export function buildSupportExcerpt(lines: LogLine[], { maxLines = SUPPORT_LINES, maxChars = SUPPORT_CHARS, now = Date.now() } = {}) {
  const note = 'Bluetooth addresses and long identifiers are replaced by [address] / [hex].';
  const body: string[] = [];
  let size = 200 + note.length; // room for the header
  for (const entry of lines.slice(0, maxLines)) {
    const when = clocked(entry) ? new Date(entry.epochMs as number).toISOString() : 'clock not set';
    const text = `${when} ${redactAddresses(String(entry.line ?? '')).replace(/\s+/g, ' ')}`;
    if (size + text.length + 1 > maxChars) break;
    body.push(text); size += text.length + 1;
  }
  const count = body.length;
  return { count, text: [`Pendant firmware log excerpt: newest ${count} ${count === 1 ? 'line' : 'lines'}, copied ${new Date(now).toISOString()}.`, note, '', ...body.reverse()].join('\n') };
}
// "Copy for support": read the newest lines, then copy. Each step reports its own failure, and the message counts
// the lines actually copied.
export async function copySupportExcerpt(request: (method: string, args: Record<string, unknown>) => Promise<unknown>, writeText: (text: string) => Promise<void>) {
  let lines: LogLine[];
  try {
    const result = await request('getTelemetry', { series: [], sampleLimit: 0, logLimit: SUPPORT_LINES, logCursor: 0 }) as { logs?: { lines?: LogLine[] } } | null;
    lines = result?.logs?.lines || [];
  } catch { return 'The firmware log could not be read just now. Try again in a moment.'; }
  if (!lines.length) return 'There are no firmware log lines to copy yet.';
  const { text, count } = buildSupportExcerpt(lines);
  try { await writeText(text); } catch { return 'Copying to the clipboard is not available here.'; }
  return `Copied the newest ${count.toLocaleString()} ${count === 1 ? 'line' : 'lines'}.`;
}
