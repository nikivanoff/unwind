// Pure helpers for "Protect recordings on the pendant" (opt-in audio encryption).
// The pendant (firmware 1.1.x) never replies to the key push: 'sent' means the
// key went out in an acknowledged Bluetooth write; whether the pendant really
// encrypts is judged from the recordings it makes afterwards (lastEvidence).
// 'write_failed': the Bluetooth write failed (not a push); 'no_device_info': the
// pendant did not report its device information, so nothing was sent.
export type ArmResult = 'sent' | 'armed' | 'unconfirmed' | 'write_failed' | 'no_device_info' | 'unsupported' | 'device_changed' | 'not_connected';
export type EvidenceResult = 'verified' | 'not_encrypting' | 'restart_gap';
/** What recordings showed about one push (pushedAt): it may be an earlier push than lastArm. */
export type Evidence = { result: EvidenceResult; at: number; pageClock: number; pushedAt?: number | null; source: 'audio' | 'log'; restartAt: number | null };
export type EncryptionStatus = {
  enabled: boolean; hasKey: boolean; keyCount: number; bound: boolean; enabledAt: number | null;
  deviceKeyChanged: number | null; lastArm: { result: ArmResult; at: number; pushedAt?: number } | null; lastEvidence?: Evidence | null; unreadable: boolean;
  pending?: boolean; armedThisConnection: boolean; armRetriesUsed?: boolean; pendantSupports: boolean | null;
};
/** Whether the pendant is connected now: an unsent key goes out before the next copy, or when it next connects. */
export type PendantLink = { connected?: boolean };
export const ENCRYPTION_OFF: EncryptionStatus = { enabled: false, hasKey: false, keyCount: 0, bound: false, enabledAt: null, deviceKeyChanged: null, lastArm: null, lastEvidence: null, unreadable: false, armedThisConnection: false, armRetriesUsed: false, pendantSupports: null };
/** Sent on the current connection: never while the pendant is known to be disconnected, whatever a cached status says. */
function armedNow(s: EncryptionStatus, link: PendantLink) { return s.armedThisConnection && link.connected !== false; }

const B32 = /^[A-Z2-7]*$/;
/** Same reading rules as the worker: case, spaces and dashes ignored; 0/1/8 read as O/I/B. */
export function normalizeRecovery(text: string) {
  return text.toUpperCase().replace(/[\s-]/g, '').replace(/0/g, 'O').replace(/1/g, 'I').replace(/8/g, 'B');
}
/** The typed last group as sent to main: whitespace and dashes removed (main's lastGroupInput applies the same rule). */
export function cleanGroup(text: string) { return text.replace(/[\s-]/g, ''); }
export function recoveryGroups(key: string) { return key.split('-').filter(Boolean); }
export function lastGroupMatches(key: string, typed: string) {
  const groups = recoveryGroups(key);
  const last = groups[groups.length - 1] || '';
  const cleaned = normalizeRecovery(typed);
  return last.length === 4 && /^[A-Za-z0-9]{4}$/.test(cleanGroup(typed)) && cleaned === last;
}
/** True once the text has the right shape to send; the worker checks the checksum. */
export function recoveryLooksComplete(text: string) {
  const cleaned = normalizeRecovery(text);
  return cleaned.length === 64 && B32.test(cleaned);
}
function keys(n: number) { return `${n} ${n === 1 ? 'key' : 'keys'}`; }
/** Turning protection on: reuse the key this PC holds (same recovery key), or make a new one. */
export function enableAction(s: EncryptionStatus): 'resume' | 'prepare' {
  return s.hasKey && !s.deviceKeyChanged && !s.unreadable ? 'resume' : 'prepare';
}
export function encryptionBadge(s: EncryptionStatus, link: PendantLink = {}): { label: string; tone: string } {
  if (s.unreadable) return { label: 'KEY FILE UNREADABLE', tone: 'amber' };
  if (s.enabled && s.deviceKeyChanged) return { label: 'NEW KEY NEEDED', tone: 'amber' };
  if (!s.enabled) return { label: 'OFF', tone: '' };
  const evidence = s.lastArm ? s.lastEvidence?.result : undefined;
  if (evidence === 'not_encrypting') return { label: 'ON · NOT ENCRYPTING', tone: 'red' };
  if (s.lastArm?.result === 'unsupported') return { label: 'ON · NOT SUPPORTED', tone: 'amber' };
  if (!armedNow(s, link)) return { label: 'ON · WAITING FOR PENDANT', tone: 'amber' };
  if (evidence === 'restart_gap') return { label: 'ON · PENDANT RESTARTED', tone: 'amber' };
  return evidence === 'verified' ? { label: 'ON', tone: 'mint' } : { label: 'ON', tone: '' };
}
/** One plain sentence for Device and Settings: whether protection is on, when the key was sent, and what recordings showed. */
export function encryptionStateText(s: EncryptionStatus, formatTime: (at: number) => string = at => new Date(at).toLocaleString(), link: PendantLink = {}) {
  if (s.unreadable) return 'The key file on this PC could not be read. It was left untouched. Restore from your recovery key to read protected recordings.';
  if (!s.enabled) return s.hasKey ? `Protection is off. This PC keeps ${keys(s.keyCount)}, so recordings protected earlier stay readable here.${enableAction(s) === 'resume' ? ' Turning it on again uses the recovery key you already saved.' : ''}` : 'Protection is off. The pendant stores recordings without encryption.';
  if (s.deviceKeyChanged) return `The pendant reported a different device key at ${formatTime(s.deviceKeyChanged)}, for example after a factory reset. Nothing was sent to it. Make a new recovery key to protect it again. Older keys stay on this PC.`;
  const arm = s.lastArm;
  const armed = armedNow(s, link);
  // A key not sent on this connection goes out before the next copy while the
  // pendant is connected (a copy may have been running), unless every write of
  // this connection already failed; otherwise when it next connects.
  const again = link.connected && !armed && !s.armRetriesUsed ? 'before the next copy' : 'when the pendant next connects';
  if (!arm) return `Protection is on. The key is sent to the pendant ${again}.`;
  if (arm.result === 'unsupported') return `Protection is on, but at ${formatTime(arm.at)} the pendant did not report an encryption key, so it cannot protect recordings.`;
  if (arm.result === 'device_changed') return `The pendant reported a different device key at ${formatTime(arm.at)}. Nothing was sent to it.`;
  const evidence = s.lastEvidence;
  // Evidence may be about an earlier push (recordings made while the pendant was away).
  const evidencePush = evidence?.pushedAt ?? arm.at;
  const resent = !!evidence?.pushedAt && !!arm.pushedAt && arm.pushedAt > evidence.pushedAt;
  if (evidence?.result === 'not_encrypting') return `Warning: the pendant recorded without encryption at ${formatTime(evidence.pageClock)}, after the key was sent at ${formatTime(evidencePush)} and without restarting in between. Those recordings on the pendant are not protected. ${resent ? `The key was sent again at ${formatTime(arm.at)}; this warning stays until a recording shows the pendant encrypting.` : `The key is sent again ${again}.`}`;
  if (evidence?.result === 'restart_gap') return `Protection is on. The pendant restarted at ${formatTime(evidence.restartAt ?? evidence.pageClock)}, after the key was sent at ${formatTime(evidencePush)}. ${resent ? `Recordings made after that restart until the key was sent again at ${formatTime(arm.at)} are not protected.` : `As after any restart, it records without encryption until the key is sent again ${again}.`}`;
  if (arm.result === 'write_failed') return `Protection is on. Sending the key to the pendant failed at ${formatTime(arm.at)}. It is sent again ${again}; until then, recordings made after a pendant restart are not protected.`;
  if (arm.result === 'no_device_info') return `Protection is on. At ${formatTime(arm.at)} the pendant did not report its device information, so the key was not sent. It is tried again ${again}; until then, recordings made after a pendant restart are not protected.`;
  if (armed) {
    if (evidence?.result === 'verified') return resent
      ? `Protection is on. Key sent to the pendant at ${formatTime(arm.at)}. Recordings since ${formatTime(evidencePush)} were checked encrypted at ${formatTime(evidence.at)}.`
      : `Protection is on. Recordings since ${formatTime(evidencePush)} are encrypted (checked ${formatTime(evidence.at)}).`;
    if (arm.result === 'unconfirmed') return `Protection is on. Key sent to the pendant at ${formatTime(arm.at)}; this Bluetooth link cannot confirm delivery, so it will be confirmed from the next recording.`;
    return `Protection is on. Key sent to the pendant at ${formatTime(arm.at)}; it will be confirmed from the next recording.`;
  }
  const lead = evidence?.result === 'verified' ? `Recordings were checked encrypted at ${formatTime(evidence.at)}.`
    : arm.result === 'unconfirmed' ? `Delivery of the key could not be confirmed at ${formatTime(arm.at)}.`
    : `Key last sent at ${formatTime(arm.at)}.`;
  return `Protection is on. ${lead} The key is sent again ${again}; until then, recordings made after a pendant restart are not protected.`;
}
