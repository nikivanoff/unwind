import { useState } from 'react';
import { X } from 'lucide-react';
import { dayKey, localMs, SOURCE_LABEL, timeInput } from './calendarShared';
import type { CalendarAccount, CalendarEvent } from './calendarShared';

type Draft = { title: string; day: string; startTime: string; endTime: string; location: string; joinUrl: string; description: string; accountId: string; guests: string };

/** Addresses typed into Guests, split on commas, semicolons, spaces or new lines. */
export const parseGuests = (text: string) => [...new Set(text.split(/[\s,;]+/).map(g => g.trim().toLowerCase()).filter(Boolean))];

/** Create or edit a meeting (in UnWind, or in a connected Google/Outlook calendar). */
export function EventEditor({ event, accounts, defaultDay, onSave, onClose }: {
  event?: CalendarEvent | null; accounts: CalendarAccount[]; defaultDay?: string;
  onSave: (event: Record<string, unknown>, accountId: string | null) => Promise<void>; onClose: () => void;
}) {
  const start = event?.start ?? (() => { const d = new Date(); d.setMinutes(0, 0, 0); d.setHours(d.getHours() + 1); return d.getTime(); })();
  const [draft, setDraft] = useState<Draft>({
    title: event?.title || '', day: event ? dayKey(event.start) : defaultDay || dayKey(start), startTime: timeInput(start), endTime: timeInput(event?.end ?? start + 30 * 60000),
    location: event?.location || '', joinUrl: event?.joinUrl || '', description: event?.description || '', accountId: event?.accountId || '',
    guests: (event?.guests || []).filter(g => !g.self).map(g => g.email).join(', '),
  });
  const original = (event?.guests || []).filter(g => !g.self).map(g => g.email);
  // Where invitations can go: a Google or Outlook calendar, on a meeting you organize, once its guests are known.
  const provider = event ? (event.source === 'local' ? null : event.source) : accounts.find(a => a.id === draft.accountId)?.provider || null;
  const canInvite = !!provider && (!event || (event.organizer !== false && Array.isArray(event.guests)));
  const typed = parseGuests(draft.guests), added = typed.filter(g => !original.includes(g));
  // Guests other than you, for the read-only line (names only when emails are not known yet).
  const others = event?.guests ? event.guests.filter(g => !g.self).map(g => g.name || g.email) : event?.attendees || [];
  const guestsChanged = typed.length !== original.length || added.length > 0;
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const set = (k: keyof Draft) => (e: { target: { value: string } }) => setDraft(d => ({ ...d, [k]: e.target.value }));
  async function save() {
    const s = localMs(draft.day, draft.startTime); let e = localMs(draft.day, draft.endTime);
    if (e <= s) e += 24 * 3600 * 1000; // ends after midnight
    setSaving(true); setError('');
    const guests = canInvite && guestsChanged ? { guests: typed } : {};
    try { await onSave({ title: draft.title, start: s, end: e, allDay: false, location: draft.location, joinUrl: draft.joinUrl.trim(), description: draft.description, ...guests }, draft.accountId || null); onClose(); }
    catch (err) { setError(err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : 'Could not save the meeting.'); }
    finally { setSaving(false); }
  }
  return <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
    <div className="modal event-editor" role="dialog" aria-modal="true" aria-labelledby="event-editor-title">
      <div className="modal-heading"><h2 id="event-editor-title">{event ? 'Edit meeting' : 'New meeting'}</h2><button className="icon-button" aria-label="Close dialog" onClick={onClose}><X size={20} /></button></div>
      <div className="event-form">
        <label>Title<input autoFocus value={draft.title} maxLength={300} onChange={set('title')} /></label>
        <div className="event-row"><label>Date<input type="date" value={draft.day} onChange={set('day')} /></label><label>Starts<input type="time" value={draft.startTime} onChange={set('startTime')} /></label><label>Ends<input type="time" value={draft.endTime} onChange={set('endTime')} /></label></div>
        <label>Location<input value={draft.location} maxLength={500} onChange={set('location')} /></label>
        <label>Meeting link<input value={draft.joinUrl} placeholder="https://…" maxLength={2000} onChange={set('joinUrl')} /></label>
        <label>Notes<textarea rows={3} value={draft.description} maxLength={4000} onChange={set('description')} /></label>
        {!event && <label>Calendar<select value={draft.accountId} onChange={set('accountId')}><option value="">UnWind (this PC only, no invitations)</option>{accounts.map(a => <option key={a.id} value={a.id}>{SOURCE_LABEL[a.provider]}{a.email ? ` · ${a.email}` : ''}</option>)}</select></label>}
        {canInvite && <label>Guests<textarea rows={2} value={draft.guests} placeholder="name@example.com, another@example.com" aria-describedby="guests-note" onChange={set('guests')} />
          <span id="guests-note" className={`guests-note${added.length ? ' sending' : ''}`}>{added.length
            ? `${provider === 'google' ? 'Google' : 'Outlook'} will email an invitation to ${added.length === 1 ? added[0] : `${added.length} people`} when you save.`
            : original.length ? 'Guests are told about changes you save.' : 'Add email addresses to send invitations.'}</span></label>}
        {event && provider && !canInvite && !!others.length && <p className="text-small muted">{event.organizer === false ? 'Guests (only the organizer can change them)' : 'Guests (they can be changed after the next sync)'}: {others.slice(0, 12).join(', ')}{others.length > 12 ? ` and ${others.length - 12} more` : ''}</p>}
        {event && event.source !== 'local' && <p className="text-small muted">Changes are saved to your {SOURCE_LABEL[event.source]} calendar too.</p>}
        {error && <p className="field-error" role="alert">{error}</p>}
      </div>
      <div className="modal-footer"><button className="button" onClick={onClose}>Cancel</button><button className="button primary" disabled={saving || !draft.title.trim()} onClick={() => void save()}>{saving ? 'Saving…' : added.length && canInvite ? 'Save and send invitations' : 'Save meeting'}</button></div>
    </div>
  </div>;
}
