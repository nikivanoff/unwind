# Contributing to UnWind

Thanks for looking. UnWind talks to real hardware that holds people's only copy of their recordings, so the bar
for anything touching the pendant, the release (freeing) path or encryption is high. Read
[docs/HOW_IT_WORKS.md](docs/HOW_IT_WORKS.md) before changing `worker/`.

## Hard rules

- **Never send a destructive pendant command.** The app only ever reboots the pendant (ResetDevice). Factory
  reset, unpair, clear storage and deleting pages outside the release proof are never sent.
- **Nothing is freed on the pendant until every page is proven byte for byte on the PC** (`worker/sync.py`,
  `ReleaseLedger`).
- **Recordings are only stored encrypted.** Exports and downloads are the only plaintext copies, each behind a
  confirm. Do not change the AES-GCM AAD labels (`pendant-local:*:v1`): they bind existing libraries.
- **Every version imports every older export format** (`docs/EXPORT_FORMAT.md`).

## Setup (Windows x64)

Node.js current LTS and Python 3.13 x64.

```powershell
npm ci
py -3.13 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r scripts/requirements-windows.txt
```

Build-time runtime, model and AI engine (network needed once; pins and hashes in `docs/DEPENDENCIES.json`,
`docs/MODEL_MANIFEST.json`, `scripts/requirements-windows.txt`):

```powershell
py -3.13 -m pip download --no-deps --only-binary=:all: --dest runtime/wheels -r scripts/requirements-windows.txt
py -3.13 scripts/prepare_runtime.py
py -3.13 scripts/prepare_model.py
py -3.13 scripts/prepare_llm_engine.py
```

Run it: `npm run build:ui` then `npm start`. (`npm run dev` alone is a browser shell with no Bluetooth.)

## Gates (run before every commit)

```powershell
npx tsc --noEmit -p .
$env:PENDANT_PYTHON = "$PWD\.venv\Scripts\python.exe"
npm test
```

`npm test` runs the Node suites, then `python3 -m unittest discover`, which does not exist on Windows. On
Windows run `node --test "tests/test_*.cjs"` for the Node suites, and run each Python module in its own process
from `tests/` (`..\.venv\Scripts\python.exe -m unittest test_worker_sync`); a single-process discover fails on
shared state. Known reds at HEAD: `test_worker_health.py`, `test_worker_storage.py` (known; being fixed).

New behaviour needs a test. A change to the copy, release or encryption path needs a test of the failure case
that motivated it.

## Build

Bump the version in `package.json`, `package-lock.json`, `src/App.tsx`, `tests/desktop_*.cjs`,
`tests/test_worker_main.py` and `worker/main.py`.

Releases are code-signed through Azure Artifact Signing (`scripts/sign-windows.cjs`, settings from the
`AZURE_*` environment variables). To build your own copy unsigned, set `UNWIND_UNSIGNED=1`. Google calendar
sign-in needs your own Google client (see `docs/CALENDAR_SETUP.md`); without `UNWIND_GOOGLE_CLIENT_SECRET` the
build leaves Google out.

```powershell
$env:UNWIND_UNSIGNED = '1'
npm run build:ui
npx electron-builder --win nsis portable --x64 '--config.directories.output=release-<version>'
.\.venv\Scripts\python.exe scripts/verify_portable.py release-<version>\UnWind-<version>-x64-Setup.exe --unsigned --allow-no-google
```

This builds the installer (`UnWind-<version>-x64-Setup.exe`: Start menu shortcut, an asked desktop shortcut and
an uninstaller, see `build/installer.nsh`) and the no-install portable exe. The package check verifies the
packaged files byte for byte against the source and writes a report under `docs/package-checks/`; run it on
each exe. It needs 7-Zip (`--sevenzip <path to 7z.exe>` if it is not on the PATH).

## Where things are

| Area | Code |
|---|---|
| Pendant protocol, copy, release proof | `worker/protocol.py`, `worker/sync.py`, `worker/evidence.py`, `worker/main.py` |
| Encrypted storage | `worker/storage.py`, `electron/core.cjs`, `electron/encryption.cjs` |
| Conversations from parts | `electron/conversations.cjs` |
| Transcription | `worker/transcription.py`, `worker/model_tiers.py`, `electron/autotranscription.cjs` |
| Local AI, Ask, search | `electron/llm_engine.cjs`, `electron/ai.cjs`, `electron/ask.cjs`, `electron/search.cjs`, `electron/semantic.cjs` |
| Calendar, meetings | `electron/calendar_sync.cjs`, `electron/meeting.cjs`, `src/Calendar.tsx`, `src/Meetings.tsx` |
| UI | `src/` (React + Vite) |
