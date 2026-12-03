'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const MAGIC = Buffer.from('PLOC1');
const AUDIO_AAD = Buffer.from('pendant-local:audio:v1');
const VAULT_AAD = Buffer.from('pendant-local:vault:v1');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function id(value) { if (typeof value !== 'string' || !UUID.test(value)) throw new Error('Invalid session identifier.'); return value; }
function encrypt(data, key, aad = AUDIO_AAD) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('Invalid encryption key.');
  const nonce = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad);
  return Buffer.concat([MAGIC, nonce, cipher.update(data), cipher.final(), cipher.getAuthTag()]);
}
function decrypt(data, key, aad = AUDIO_AAD) {
  if (data.length < 33 || !data.subarray(0, 5).equals(MAGIC)) throw new Error('Unrecognized encrypted data.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, data.subarray(5, 17));
  decipher.setAAD(aad); decipher.setAuthTag(data.subarray(-16));
  try { return Buffer.concat([decipher.update(data.subarray(17, -16)), decipher.final()]); }
  catch { throw new Error('Encrypted data could not be authenticated. No data was overwritten.'); }
}
function atomicWrite(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  try { fs.renameSync(tmp, file); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
  if (process.platform !== 'win32') { const d = fs.openSync(path.dirname(file), 'r'); try { fs.fsyncSync(d); } finally { fs.closeSync(d); } }
}
class Vault {
  constructor(root, key) { this.root = root; this.key = key; this.file = path.join(root, 'library.enc'); fs.mkdirSync(path.join(root, 'audio'), { recursive:true, mode:0o700 }); }
  load() {
    if (!fs.existsSync(this.file)) return { sessions: [], settings:{modelPath:'', language:'', closeToTray:false}, tombstones:[] };
    const parsed = JSON.parse(decrypt(fs.readFileSync(this.file), this.key, VAULT_AAD).toString('utf8'));
    if (!Array.isArray(parsed.sessions) || !parsed.settings || !Array.isArray(parsed.tombstones)) throw new Error('Library format is invalid. Data has not been reset.');
    return parsed;
  }
  save(data) { atomicWrite(this.file, encrypt(Buffer.from(JSON.stringify(data)), this.key, VAULT_AAD)); }
  audioFile(sessionId) { return path.join(this.root, 'audio', `${id(sessionId)}.enc`); }
  writeAudio(sessionId, data) { atomicWrite(this.audioFile(sessionId), encrypt(data, this.key)); }
  hasAudio(sessionId) { try { const stat=fs.statSync(this.audioFile(sessionId)); return stat.isFile()&&stat.size>33; } catch { return false; } }
  hasJournal(sessionId) { const valid=id(sessionId);return ['.journal','.source'].some(suffix=>{try{return fs.statSync(path.join(this.root,'audio',valid+suffix)).isFile();}catch{return false;}}); }
  readAudio(sessionId) {
    const file=this.audioFile(sessionId);
    try { return decrypt(fs.readFileSync(file), this.key); }
    catch(error) {
      if(['ENOENT','ENOTDIR','EISDIR'].includes(error.code))throw new Error('No playable audio has been saved for this session. Any encrypted recovery journal was retained.');
      if(['EACCES','EPERM'].includes(error.code))throw new Error('The saved audio cannot be accessed. Check local storage permissions; no data was reset.');
      throw error;
    }
  }
  removeAudio(sessionId) {
    const valid = id(sessionId), dir = path.join(this.root, 'audio');
    for (const name of fs.readdirSync(dir)) {
      if (name === `${valid}.enc` || name.startsWith(`${valid}.`)) fs.rmSync(path.join(dir, name), { recursive: false, force: true });
    }
  }
}
function segments(input) {
  if (!Array.isArray(input) || input.length > 20000) throw new Error('Invalid transcript segments.');
  let last = 0;
  return input.map(s => {
    if (!s || !Number.isFinite(s.start) || !Number.isFinite(s.end) || s.start < 0 || s.end < s.start || s.start < last || typeof s.text !== 'string' || s.text.length > 100000) throw new Error('Transcript timestamps or text are invalid.');
    last = s.start;
    // PC meeting recordings label each line by channel (You / Others); in Lifelog
    // and Library a person may name any line's speaker. Short, single-line names only.
    const speaker = typeof s.speaker === 'string' ? s.speaker.replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) : '';
    return speaker ? { start:s.start, end:s.end, text:s.text, speaker } : { start:s.start, end:s.end, text:s.text };
  });
}
function timestamp(seconds, srt = false) {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const hh = Math.floor(ms / 3600000), mm = Math.floor(ms / 60000) % 60, ss = Math.floor(ms / 1000) % 60;
  const base = [hh, mm, ss].map(n => String(n).padStart(2,'0')).join(':');
  return srt ? `${base},${String(ms % 1000).padStart(3,'0')}` : base;
}
function exportText(session, format) {
  if (format === 'json') return JSON.stringify({schemaVersion:1, ...session}, null, 2) + '\n';
  if (format === 'srt') return session.segments.map((s,i) => `${i+1}\n${timestamp(s.start,true)} --> ${timestamp(s.end,true)}\n${s.text}\n`).join('\n');
  if (format === 'txt') return `${session.title}\n${session.createdAt}\n\n` + session.segments.map(s => `[${timestamp(s.start)}] ${s.text}`).join('\n\n') + '\n';
  throw new Error('Unknown export format.');
}
module.exports = { encrypt, decrypt, atomicWrite, Vault, id, segments, timestamp, exportText, AUDIO_AAD, VAULT_AAD };
