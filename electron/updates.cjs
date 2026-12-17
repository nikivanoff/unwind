'use strict';
// Asks the public repository which release is newest, so the app can say when a newer UnWind exists.
// Only the version number is read; the release page link is built from it, never taken from the reply.
// Nothing about the user, this PC or the recordings is sent: the request carries a generic User-Agent only.

const LATEST_URL = 'https://api.github.com/repos/nikivanoff/unwind/releases/latest';
const RELEASE_PAGE = 'https://github.com/nikivanoff/unwind/releases/tag/v';
const DAY_MS = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 15000;

function parseVersion(text) {
  const m = /^v?(\d{1,4})\.(\d{1,4})\.(\d{1,4})$/.exec(String(text || '').trim());
  return m ? m.slice(1).map(Number) : null;
}

function isNewer(candidate, current) {
  const a = parseVersion(candidate), b = parseVersion(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

function createUpdateChecker({ currentVersion, enabled, onChange = () => {}, fetchImpl = globalThis.fetch, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let state = { checking: false, latest: '', available: false, url: '', checkedAt: null, error: '' };
  let timer = null, inFlight = null, stopped = false;
  const set = patch => { state = { ...state, ...patch }; onChange(); };

  async function check() {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      set({ checking: true, error: '' });
      const controller = new AbortController();
      const t = setTimer(() => controller.abort(), TIMEOUT_MS);
      try {
        const r = await fetchImpl(LATEST_URL, { signal: controller.signal, redirect: 'error', headers: { accept: 'application/vnd.github+json', 'user-agent': 'UnWind' } });
        if (!r || r.status !== 200) throw new Error(`The update server answered ${r?.status ?? 'nothing'}.`);
        const body = await r.json();
        const version = parseVersion(body?.tag_name);
        if (!version) throw new Error('The latest release has no version number.');
        const latest = version.join('.');
        const available = isNewer(latest, currentVersion);
        set({ checking: false, latest, available, url: available ? RELEASE_PAGE + latest : '', checkedAt: now(), error: '' });
      } catch (e) {
        set({ checking: false, checkedAt: now(), error: e?.name === 'AbortError' ? 'The update check timed out.' : 'Could not reach GitHub to check for updates.' });
      } finally {
        clearTimer(t);
        inFlight = null;
      }
      return snapshot();
    })();
    return inFlight;
  }

  // First check a minute after start, then once a day; each tick skips the request while the switch is off.
  function schedule(delay) {
    if (stopped) return;
    timer = setTimer(async () => { timer = null; if (enabled()) await check(); schedule(DAY_MS); }, delay);
    timer?.unref?.();
  }

  function start(firstDelay = 60000) { if (!timer) schedule(firstDelay); }
  function stop() { stopped = true; if (timer) clearTimer(timer); timer = null; }
  function snapshot() { return { ...state, enabled: !!enabled(), current: currentVersion }; }

  return { check, start, stop, snapshot };
}

module.exports = { createUpdateChecker, isNewer, parseVersion, LATEST_URL, RELEASE_PAGE };
