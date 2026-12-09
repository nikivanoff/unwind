import { useEffect, useState } from 'react';
import { pendantLine } from './format';
import type { PendantVitals } from './format';

/** The always-visible "is my pendant alive and working?" line (sidebar). */
export function PendantStatusLine({ vitals, connected, copying, micFault, cadenceMinutes, autoSync }: { vitals: PendantVitals | null | undefined; connected: boolean; copying: boolean; micFault: boolean; cadenceMinutes?: number; autoSync?: boolean }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 30000); return () => clearInterval(t); }, []);
  const line = pendantLine({ vitals, connected, copying, micFault, cadenceMinutes, autoSync, now });
  // A labelled group, not a live region: the minutes change all day and must not be read out each time.
  return <div className={`pendant-line ${line.tone}`} role="group" aria-label={`Pendant status. ${line.hint}`} title={line.hint}>
    <span className="pendant-dot" aria-hidden="true" />
    <div><strong>{line.head}</strong><span>{line.details.join(' · ')}</span></div>
  </div>;
}
