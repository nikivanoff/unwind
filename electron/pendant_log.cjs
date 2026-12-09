'use strict';
// A small local record of what the app asked the pendant to do, and when: restart, free
// space, light, connect, copy. When a pendant restarts, this says whether the app had asked
// for it (the firmware also restarts by itself after each free). Content-free by design:
// command names, times and outcomes only; never an address, a name, audio or text.
// ok:false means the command was attempted and not confirmed, not that it never left this PC.
const fs = require('fs');
const path = require('path');

const COMMANDS = new Set(['connect', 'disconnect', 'connection_lost', 'copy_start', 'copy_end', 'free', 'restart', 'light']);
const ORIGINS = new Set(['you', 'automatic']);
const MAX_ENTRIES = 4000;  // about two weeks at a 15-minute sync

function createPendantLog({ file, now = () => Date.now(), max = MAX_ENTRIES } = {}) {
  let entries = null;
  function load() {
    if (entries) return entries;
    try { const parsed = JSON.parse(fs.readFileSync(file, 'utf8')); entries = Array.isArray(parsed) ? parsed.filter(valid).map(e => ({ at: e.at, command: e.command, origin: e.origin, ok: e.ok, ...(Number.isSafeInteger(e.count) ? { count: e.count } : {}) })).slice(-max) : []; }
    catch { entries = []; }
    return entries;
  }
  function valid(e) { return e && typeof e === 'object' && typeof e.at === 'string' && COMMANDS.has(e.command) && ORIGINS.has(e.origin) && typeof e.ok === 'boolean'; }
  function add(command, origin, ok = true, detail = undefined) {
    if (!COMMANDS.has(command) || !ORIGINS.has(origin)) return null;
    const entry = { at: new Date(now()).toISOString(), command, origin, ok: ok === true };
    // Only whole numbers (pages freed, a brightness percent) ride along: nothing that could hold content.
    if (Number.isSafeInteger(detail)) entry.count = detail;
    entries = [...load(), entry].slice(-max);
    try { const tmp = `${file}.tmp`; fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(tmp, JSON.stringify(entries)); fs.renameSync(tmp, file); } catch { /* a diagnostic never blocks a pendant command */ }
    return entry;
  }
  function recent(sinceMs = 0) { return load().filter(e => Date.parse(e.at) >= sinceMs); }
  function last(command) { const all = load(); for (let i = all.length - 1; i >= 0; i--) if (all[i].command === command && all[i].ok) return all[i]; return null; }
  return { add, recent, last };
}

module.exports = { createPendantLog, COMMANDS, MAX_ENTRIES };
