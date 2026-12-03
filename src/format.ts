// Pure renderer helpers shared by the pages; tests/test_ui_helpers.cjs runs them under node.

// "1 part", "3 parts", "1,204 frames".
export function plural(count: number, one: string, many = `${one}s`) { return `${(count || 0).toLocaleString()} ${count === 1 ? one : many}`; }

// Rough length for banner copy: "6 sec", "5 min".
export function roughLength(seconds: number) { const s = Math.max(0, seconds || 0); return s < 59.5 ? `${Math.max(1, Math.round(s))} sec` : `${Math.round(s / 60)} min`; }

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// A resolved local due date (YYYY-MM-DD) as "Fri, Nov 27", with the year only when it is not the current one.
// Anything that is not a real calendar date returns null so callers fall back to the spoken phrase.
export function dueDateLabel(dueDate: unknown, now = new Date()) {
  const m = typeof dueDate === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(dueDate) : null;
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(y, mo - 1, d);
  if (date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d) return null;
  return `${WEEKDAYS[date.getDay()]}, ${MONTHS[mo - 1]} ${d}${y === now.getFullYear() ? '' : `, ${y}`}`;
}
// What a due chip says, and the original phrase for its tooltip when a date was resolved.
export function dueDisplay(item: { due?: string; dueText?: string; dueDate?: string }, now = new Date()) {
  const phrase = (item.due ?? item.dueText ?? '').trim();
  const label = dueDateLabel(item.dueDate, now);
  if (label) return { text: label, title: phrase || undefined };
  return phrase ? { text: phrase, title: undefined } : null;
}

// Lifelog rows: two or more consecutive brief conversations (backend `brief: true`: under 15 s of audio and no
// speech) collapse into one expandable row; a lone brief conversation stays a normal card.
export type LifelogRow<T> = { kind: 'conversation'; conversation: T } | { kind: 'brief'; id: string; conversations: T[] };
export function groupBriefConversations<T extends { id: string; brief?: boolean }>(list: T[]): LifelogRow<T>[] {
  const rows: LifelogRow<T>[] = [];
  let run: T[] = [];
  const flush = () => {
    if (run.length > 1) rows.push({ kind: 'brief', id: `brief-${run[0].id}`, conversations: run });
    else for (const conversation of run) rows.push({ kind: 'conversation', conversation });
    run = [];
  };
  for (const c of list) { if (c.brief === true) run.push(c); else { flush(); rows.push({ kind: 'conversation', conversation: c }); } }
  flush();
  return rows;
}
// A group's open state is keyed by its members, not by the row id: the id follows the newest clip, which changes
// when a sync adds a newer brief clip or the newest one gains speech, and the group must not fold up under the user.
export function briefRowOpen<T extends { id: string }>(row: { conversations: T[] }, openIds: ReadonlySet<string>) { return row.conversations.some(c => openIds.has(c.id)); }
export function toggleBriefRow<T extends { id: string }>(openIds: ReadonlySet<string>, row: { conversations: T[] }) {
  const next = new Set(openIds);
  if (briefRowOpen(row, openIds)) for (const c of row.conversations) next.delete(c.id); else for (const c of row.conversations) next.add(c.id);
  return next;
}

// Duplicate scan entries for the Library banner. The scan's own title/createdAt/duration win; missing fields fall
// back to the listed session, and `listed` says whether the copy can be opened in the Library list. The scan title
// already carries " · Part N" (main.cjs duplicateTitle), so a fallback title adds it the same way and callers show
// `title` as is.
export type DuplicateScanItem = { sessionId: string; title?: string; duration?: number; createdAt?: string };
type ListedSession = { id: string; title?: string; createdAt?: string; duration?: number; partIndex?: number };
export function duplicateEntries(items: DuplicateScanItem[] | undefined, sessions: ListedSession[]) {
  const validDate = (v: unknown) => typeof v === 'string' && !Number.isNaN(new Date(v).getTime()) ? v : null;
  const validLength = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
  return (items || []).filter(item => item && typeof item.sessionId === 'string').map(item => {
    const s = sessions.find(x => x.id === item.sessionId);
    const part = s && Number.isInteger(s.partIndex) && (s.partIndex as number) > 0 ? ` · Part ${s.partIndex}` : '';
    const title = (typeof item.title === 'string' && item.title.trim()) || (s ? `${s.title?.trim() || 'Untitled recording'}${part}` : 'Untitled recording');
    return { sessionId: item.sessionId, title, createdAt: validDate(item.createdAt) ?? validDate(s?.createdAt), duration: validLength(item.duration) ?? validLength(s?.duration), listed: !!s };
  });
}

// Desktop notices are plain strings (older bridges may send objects). Dismissal lasts only for this window's
// session and only while the backend keeps reporting that exact text: once it drops out of the list the
// dismissal is forgotten, so a later recurrence (or a changed aggregated count) is shown again.
export function noticeText(notice: unknown) { return typeof notice === 'string' ? notice : 'There is a new desktop notification.'; }
export function pruneDismissed(dismissed: ReadonlySet<string>, notices: unknown[]) {
  const present = new Set((notices || []).map(noticeText));
  const next = new Set([...dismissed].filter(text => present.has(text)));
  return next.size === dismissed.size ? dismissed : next;
}
export function visibleNotices(notices: unknown[], dismissed: ReadonlySet<string>) {
  return [...new Set((notices || []).map(noticeText))].filter(text => !dismissed.has(text));
}
