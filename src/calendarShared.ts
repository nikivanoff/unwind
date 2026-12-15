// Shared by Calendar and Meetings.
export type CalendarEvent = {
  id: string; source: 'local' | 'google' | 'microsoft'; accountId: string | null; title: string; start: number; end: number; allDay: boolean;
  location: string; joinUrl: string; description: string; attendees: string[]; pending: string | null;
  guests?: Guest[]; organizer?: boolean; // guests with emails: synced events, once a sync has read them
  autoRecord: boolean; autoRecordChoice: boolean | null; recordingStarted: boolean;
  alsoIn?: { id: string; accountId: string | null; source: CalendarEvent['source'] }[]; // the same meeting in other connected calendars
};
export type Guest = { email: string; name: string; response: 'accepted' | 'declined' | 'tentative' | 'none'; self: boolean; organizer: boolean };
export type CalendarAccount = { id: string; provider: 'google' | 'microsoft'; email: string; connectedAt: number | null; lastSync: number | null; error: string };
export type CalendarState = {
  autoRecordAll: boolean; microphone: boolean; accounts: CalendarAccount[]; events: CalendarEvent[]; syncing: boolean;
  providers: Record<'google' | 'microsoft', { label: string; configured: boolean }>;
};
export type CaptureLite = { id: string; title: string; start: number; end: number; duration: number; summary?: string; imported?: boolean };
export type Request = (method: string, args?: Record<string, unknown>) => Promise<unknown>;

export const LEAD_MS = 60 * 1000, TAIL_MS = 2 * 60 * 1000;
const pad = (n: number) => String(n).padStart(2, '0');
export const dayKey = (ms: number) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
export const timeOf = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
export const dateOf = (ms: number) => new Date(ms).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
export function lengthOf(seconds: number) {
  const m = Math.round(seconds / 60);
  if (m < 1) return `${Math.max(1, Math.round(seconds))} sec`;
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
}
export const SOURCE_LABEL: Record<CalendarEvent['source'], string> = { local: 'UnWind', google: 'Google', microsoft: 'Outlook' };
// Which calendar an event is in: "Outlook · me@work.com" (several accounts of one provider stay apart).
export function calendarName(e: { source: CalendarEvent['source']; accountId: string | null }, accounts: CalendarAccount[] = []) {
  const a = e.source === 'local' ? null : accounts.find(x => x.id === e.accountId);
  return a?.email ? `${SOURCE_LABEL[e.source]} · ${a.email}` : SOURCE_LABEL[e.source];
}
// A steady colour per connected account (by connection order); UnWind's own meetings have none.
export const ACCOUNT_TONES = 6;
export function accountTone(accountId: string | null, accounts: CalendarAccount[] = []) {
  const i = accountId ? accounts.findIndex(a => a.id === accountId) : -1;
  return i < 0 ? '' : `tone-${i % ACCOUNT_TONES}`;
}

// The capture recorded during a meeting (overlapping it, allowing the auto-record lead and tail).
export function captureFor(event: Pick<CalendarEvent, 'start' | 'end'>, captures: CaptureLite[]) {
  let best: CaptureLite | null = null, overlap = 0;
  for (const c of captures) {
    const o = Math.min(c.end, event.end + TAIL_MS) - Math.max(c.start, event.start - LEAD_MS);
    if (o > overlap) { overlap = o; best = c; }
  }
  return overlap > 60 * 1000 ? best : null;
}

// "2026-11-30" + "14:30" -> local ms
export function localMs(day: string, time: string) {
  const [y, m, d] = day.split('-').map(Number), [h, min] = (time || '00:00').split(':').map(Number);
  return new Date(y, m - 1, d, h || 0, min || 0).getTime();
}
export const timeInput = (ms: number) => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };

/** Guest replies for a meeting row, e.g. "2 going · 1 no reply" (yourself left out); '' when guests are not known. */
export function replySummary(guests: Guest[] | undefined): string {
  const others = (guests || []).filter(g => !g.self);
  const parts: [Guest['response'], string][] = [['accepted', 'going'], ['tentative', 'maybe'], ['declined', 'not going'], ['none', 'no reply']];
  return parts.map(([r, label]) => [others.filter(g => g.response === r).length, label] as const).filter(([n]) => n > 0).map(([n, label]) => `${n} ${label}`).join(' · ');
}
