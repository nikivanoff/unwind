'use strict';
// The app was renamed from Pendant Local to UnWind (2026-12-02). Its data
// folder follows: on the first start of UnWind, %LOCALAPPDATA%\Pendant Local is
// renamed to %LOCALAPPDATA%\UnWind in one step (same drive, nothing copied, nothing
// deleted). Runs before Chromium touches the user-data folder.
//
// Outcomes:
//   fresh     no old folder: use the new one.
//   current   the new folder already holds a library: use it. If an old folder also
//             holds one (an old Pendant Local started after the move), `leftover`
//             names it so the app can tell the user; it is never touched.
//   moved     the old folder was renamed to the new name.
//   in-use    Windows kept refusing the rename for a few seconds (Pendant Local still
//             running, or a window showing its folder). The caller must not start, so
//             two apps never open one library.
// A new folder without a library (only browser cache, from a start that could not
// move) is set aside as "UnWind (unused <stamp>)" first, never deleted.
// An exclusive lock file makes two UnWind starts in the same moment take turns, so the
// second never sets aside the library the first has just moved in.
const fs = require('fs');
const path = require('path');

const OLD_NAME = 'Pendant Local';
const NEW_NAME = 'UnWind';
const IN_USE = new Set(['EBUSY', 'EPERM', 'EACCES']);
const LOCK_NAME = 'UnWind.migrate.lock';

function stamp(now) { return new Date(now).toISOString().replace(/[:.]/g, '-').slice(0, 19); }
function pause(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

function decide(base, fsImpl, now) {
  const from = path.join(base, OLD_NAME), to = path.join(base, NEW_NAME);
  const has = p => { try { return fsImpl.existsSync(p); } catch { return false; } };
  if (has(path.join(to, 'private'))) return { outcome: 'current', dir: to, leftover: has(path.join(from, 'private')) ? from : null };
  if (!has(from)) return { outcome: 'fresh', dir: to };
  let setAside = null;
  try {
    if (has(to)) { setAside = path.join(base, `${NEW_NAME} (unused ${stamp(now)})`); fsImpl.renameSync(to, setAside); }
    fsImpl.renameSync(from, to);
    return { outcome: 'moved', dir: to, setAside };
  } catch (e) {
    if (setAside && !has(to)) { try { fsImpl.renameSync(setAside, to); setAside = null; } catch { /* left set aside; harmless */ } }
    throw e;
  }
}

function migrateDataFolder(base, { fsImpl = fs, now = Date.now(), attempts = 6, waitMs = 500, sleep = pause } = {}) {
  const lock = path.join(base, LOCK_NAME);
  let fd = null;
  for (let i = 0; fd === null; i++) {
    try { fd = fsImpl.openSync(lock, 'wx'); }
    catch (e) {
      if (e?.code !== 'EEXIST') throw e;
      let age = 0; try { age = Date.now() - fsImpl.statSync(lock).mtimeMs; } catch { continue; }
      if (age > 60000 || i >= 20) { try { fsImpl.unlinkSync(lock); } catch { /* raced; retry */ } continue; } // stale lock from a crash
      sleep(250);
    }
  }
  try {
    for (let i = 1; ; i++) {
      try { return decide(base, fsImpl, now); }
      catch (e) {
        if (!IN_USE.has(e?.code)) throw e;
        if (i >= attempts) return { outcome: 'in-use', dir: null, error: e.code };
        sleep(waitMs); // antivirus or the search indexer can hold a handle for a moment
      }
    }
  } finally {
    try { fsImpl.closeSync(fd); } catch { /* ignore */ }
    try { fsImpl.unlinkSync(lock); } catch { /* ignore */ }
  }
}

// A path saved inside the old folder (".../Pendant Local/models/x"), pointed at the
// same place in the renamed one. Anything else is returned unchanged.
function relocatePath(p, base) {
  if (typeof p !== 'string' || !p || !base) return p;
  const old = path.join(base, OLD_NAME);
  if (p.length <= old.length || p.slice(0, old.length).toLowerCase() !== old.toLowerCase() || !/[\\/]/.test(p[old.length])) return p;
  return path.join(base, NEW_NAME, p.slice(old.length + 1));
}

// After the move (0.3.0) the saved model path still named the old folder, so every
// transcription failed with "Model must be an existing absolute local directory" and
// copies made after the move were never transcribed (2026-12-02). Point the path at
// the moved model, then queue the recordings that failed only for that reason.
const MISSING_MODEL = /absolute local directory/i;
function repairAfterMove(library, { base, exists = p => fs.existsSync(p), now = new Date().toISOString() } = {}) {
  const settings = library.settings || {}, out = { modelPath: false, requeued: 0 };
  const moved = relocatePath(settings.modelPath, base);
  if (moved !== settings.modelPath && exists(path.join(moved, 'model.bin'))) { settings.modelPath = moved; out.modelPath = true; }
  if (!settings.modelPath || !exists(path.join(settings.modelPath, 'model.bin'))) return out;
  const gone = new Set(library.tombstones || []);
  for (const s of library.sessions || []) {
    const m = s.autoTranscription;
    if (gone.has(s.id) || s.userEdited || !MISSING_MODEL.test(String(s.error || '')) || m?.state !== 'failed') continue;
    s.autoTranscription = { state: 'queued', finalized: true, enrolledAt: m.enrolledAt || now, finalizedAt: now, reason: 'model_moved' };
    s.error = ''; if (s.status === 'error') s.status = 'ready';
    out.requeued++;
  }
  return out;
}

module.exports = { migrateDataFolder, relocatePath, repairAfterMove, OLD_NAME, NEW_NAME, LOCK_NAME };
