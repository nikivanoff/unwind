'use strict';
// Opt-in pendant audio encryption: the private key and its recovery key stay in
// the worker (pendant_crypto.py). Main only relays a sanitized status and the
// user's explicit requests; nothing here is logged or persisted.
// 'sent': the key went out in an acknowledged write (firmware 1.1.x never replies);
// 'write_failed': the write failed, 'no_device_info': nothing was sent.
// lastEvidence: what pages recorded after a push showed (worker page_evidence),
// naming that push (pushedAt). armRetriesUsed: every write of this connection
// failed, so nothing more is sent until the pendant reconnects.
const ARM_RESULTS = new Set(['sent', 'armed', 'unconfirmed', 'write_failed', 'no_device_info', 'unsupported', 'device_changed', 'not_connected']);
const EVIDENCE_RESULTS = new Set(['verified', 'not_encrypting', 'restart_gap']);
const OFF = Object.freeze({enabled:false,hasKey:false,keyCount:0,bound:false,enabledAt:null,deviceKeyChanged:null,lastArm:null,lastEvidence:null,unreadable:false,pending:false,armedThisConnection:false,armRetriesUsed:false,pendantSupports:null});
const time = value => Number.isSafeInteger(value) && value > 0 ? value : null;
function safeEncryptionStatus(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {...OFF};
  const arm = value.lastArm && typeof value.lastArm === 'object' && ARM_RESULTS.has(value.lastArm.result) && time(value.lastArm.at)
    ? {result:value.lastArm.result, at:value.lastArm.at, ...(time(value.lastArm.pushedAt) ? {pushedAt:value.lastArm.pushedAt} : {})} : null;
  const e = value.lastEvidence;
  const evidence = arm && e && typeof e === 'object' && EVIDENCE_RESULTS.has(e.result) && time(e.at) && time(e.pageClock)
    ? {result:e.result, at:e.at, pageClock:e.pageClock, pushedAt:time(e.pushedAt), source:e.source === 'log' ? 'log' : 'audio', restartAt:e.result === 'restart_gap' ? time(e.restartAt) : null} : null;
  return {
    enabled: value.enabled === true, hasKey: value.hasKey === true,
    keyCount: Number.isSafeInteger(value.keyCount) && value.keyCount >= 0 && value.keyCount <= 64 ? value.keyCount : 0,
    bound: value.bound === true, enabledAt: time(value.enabledAt), deviceKeyChanged: time(value.deviceKeyChanged),
    lastArm: arm, lastEvidence: evidence, unreadable: value.unreadable === true, pending: value.pending === true,
    armedThisConnection: value.armedThisConnection === true, armRetriesUsed: value.armRetriesUsed === true,
    pendantSupports: typeof value.pendantSupports === 'boolean' ? value.pendantSupports : null,
  };
}
// The recovery key is 16 groups of 4 base32 characters; the worker checks the checksum.
function recoveryInput(value) {
  if (typeof value !== 'string' || value.length > 200 || !/^[A-Za-z0-9\s-]+$/.test(value)) throw new Error('Enter the recovery key exactly as it was shown: 16 groups of 4 letters and digits.');
  return value;
}
// Same reading rule as the renderer (src/protection.ts cleanGroup): whitespace
// and dashes ignored, 4 letters or digits in any case ("QX 7M", "qx-7m").
function lastGroupInput(value) {
  const cleaned = typeof value === 'string' && value.length <= 40 ? value.replace(/[\s-]/g, '') : '';
  if (!/^[A-Za-z0-9]{4}$/.test(cleaned)) throw new Error('Type the last group of 4 characters of your recovery key.');
  return cleaned;
}
function tokenInput(value) {
  if (typeof value !== 'string' || !/^[0-9a-f]{32}$/.test(value)) throw new Error('Start again: the recovery key shown is no longer current.');
  return value;
}
function safeRecoveryKeys(value) {
  const keys = Array.isArray(value?.keys) ? value.keys : [];
  return keys.slice(0, 64).filter(k => typeof k?.recoveryKey === 'string' && /^[A-Z2-7]{4}(-[A-Z2-7]{4}){15}$/.test(k.recoveryKey))
    .map(k => ({recoveryKey:k.recoveryKey, createdAt:time(k.createdAt), current:k.current === true}));
}
function safePrepared(value) {
  if (typeof value?.recoveryKey !== 'string' || !/^[A-Z2-7]{4}(-[A-Z2-7]{4}){15}$/.test(value.recoveryKey)) throw new Error('A recovery key could not be created. Nothing was changed.');
  return {recoveryKey:value.recoveryKey, token:tokenInput(value.token)};
}
module.exports = {safeEncryptionStatus, recoveryInput, lastGroupInput, tokenInput, safeRecoveryKeys, safePrepared, ENCRYPTION_OFF:OFF};
