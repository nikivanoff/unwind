# UnWind — Windows portable v0.1.7

UnWind is an independent experimental Windows 11 x64 companion for encrypted Limitless Pendant audio and offline CPU transcription. It bundles Python and a multilingual Whisper Tiny model. You do not need an account, Python installation, cloud inference, or model download. The executable is code-signed (publisher: Nik Ivanoff); a new signature can still meet a SmartScreen warning at first. Do not disable Windows security or download DLLs from third-party sites.

Tested on Windows with a physical pendant: stored speech retrieval, live capture and playback, local transcription, and LED control. Pairing can be fragile: **once the pendant is paired and working, avoid resetting or unpairing it.**

## Upgrade and connect once

1. Fully exit the previous app, including tray **Exit** if enabled. Do not run two versions together.
2. Verify the outer portable EXE against the supplied checksum:

   ```powershell
   Get-FileHash .\UnWind-0.1.7-x64-Portable.exe -Algorithm SHA256
   ```

3. Launch it and check **Settings → App version: 0.1.7**. Do not extract and move only an inner executable.
4. Keep Windows Bluetooth on and phone Bluetooth off for the PC test. Check the saved preferred pendant first: a successful v0.1.5 preference is retained. If none is saved, in **Device**, scan and explicitly connect once. Successful GATT validation establishes the private preferred-device setting; an advertisement alone does not.

On later app launches, the ready core runtime can reconnect only to that remembered compatible pendant and refresh capacity. An absent pendant does not prevent local library use. Disable auto-connect in Settings if unwanted; a deliberate disconnect is respected for the current run. No live microphone capture, brightness change, or device-space release happens automatically. Automatic stored sync can copy existing recordings while idle; disable it separately if unwanted. This is app-opening reconnect, not installation of a Windows login-startup service.

The app ID, Local AppData path, encrypted library, audio/journal format, and Windows user-bound DPAPI key are retained. Never delete the library/key to troubleshoot. “Portable” describes the executable, not a movable encrypted library.

## Check local runtime and transcription

Core/Bluetooth and transcription use separate processes. Core does not import NumPy. Transcription bootstraps native modules on its main thread before reading input, retaining the Windows startup fix. Each process startup has a one-minute deadline; unavailable transcription does not necessarily disable usable Bluetooth.

If needed, install or repair only the [official Microsoft Visual C++ v14 x64 Redistributable](https://aka.ms/vc14/vc_redist.x64.exe), follow its prompts, then reopen or use **Retry runtime**. The required `msvcp140.dll` and `msvcp140_1.dll` are not bundled. See [Microsoft's supported-runtime guidance](https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist?view=msvc-170). No prerequisite installer runs silently.

Import a small consenting WAV/MP3/M4A/OGG/FLAC file and choose **Transcribe**. Imports and each playback file are bounded to 50 MiB. Listen, review, edit, search, and explicitly export TXT, JSON, SRT, or audio. Exports are unencrypted: choose a trusted, non-cloud-synced destination. Tiny favors small size over accuracy. A larger installed faster-whisper/CTranslate2 directory can be selected; it needs `model.bin`, `config.json`, and `tokenizer.json`. GGUF/whisper.cpp models are not compatible. No automatic model download or cloud fallback occurs.

## Automatic syncing and the manual fallback

With auto-sync enabled, the running app checks the preferred pendant every 15 minutes by default. Settings provides an opt-out and cadence choices. If permitted, it can reconnect when the pendant returns, check fresh page status, and copy stored audio while idle. A full copy with unchanged page boundaries can skip another batch transfer; periodic rechecks handle changing data. Partial/errors back off rather than overlap or loop rapidly, with a safe specific reason and next action. **Sync now** remains available after a missed check.

Playback, manual transcription, desktop operations, explicit disconnect, suspension and a user pause are respected. Low-resource automatic transcription can overlap stored copying in its separate process. Stopping an automatic copy pauses further background copying until you resume. The normal app process must remain running; closing the window keeps it running in the tray (Settings → App preferences → Close to system tray). Closed-app syncing, a Windows service, wake requests and automatic device-space release are not implemented. Automatic copying does not stop the pendant from filling up.

## Automatic local transcription as parts arrive

**Automatically transcribe synced parts** is enabled by default under Settings → Automatic local transcription. Newly finalized playable stored parts enter a durable encrypted metadata queue. One background STT job runs with one CPU inference thread, CPU INT8, and a bounded single-model cache; the remaining stored copy may continue. Only the active part is decoded for inference, not the whole queue. The model and active audio still use RAM/CPU; a slower PC or larger model can build a backlog.

Both manual and automatically polled stored copies are eligible. Imported files, live streams, empty/duplicate evidence and a blanket sweep of historical audio are not. Completed transcripts (including empty successful results), edits and deletion tombstones are protected. Enrolled unfinished work resumes after restart; failures and explicit current-job cancellation do not retry themselves automatically.

Device and Settings show the waiting count and automatic status. Turning the toggle off leaves audio/queued work intact and cancels active background processing safely. Manual Transcribe takes priority after the old inference drains. Windows suspend/quit stop scheduling; app-open/tray rules still apply. Automatic transcription does not promote partial custody or clear capture warnings, release device pages, or send audio anywhere.

## Record away, return, copy

Use the pendant's physical recording control with consent and a visible indicator. PC stop/disconnect is not microphone mute.

1. Return to the PC, reconnect if necessary, and choose **Refresh capacity**. Fresh valid status shows free/total pages and page percentage, not hours or exact bytes. At **10% or less free**, a warning appears. Missing, stale, invalid, or failed capacity is unknown, not empty.
2. Choose **Copy stored recordings**. The app obtains fresh status and an inclusive snapshot, preserves encrypted raw notifications before parsing, and requests stored-page download. No destructive page ACK is sent during copying. New later pages are outside the completion claim.
3. Long downloads continue beyond the old ten-minute ceiling and are stored in automatic audio parts, targeting about five minutes at complete-message boundaries. These are storage parts, not confirmed original recording boundaries. Transfer progress is cumulative; each library part has its own real duration/size. Select later parts for speech beyond ten minutes, and play/transcribe/export each individually.
4. Wait for the full outcome. Complete requires contiguous verified coverage, valid retained source/audio for every required part, and successful cleanup/finalization. Highest-page-seen, a playable part, or an idle timeout is not full completion.
5. Review automatic local transcript results as finished parts are processed, listen for known speech, check plausible duration/rate, then reopen and verify persistence. Keep the PC awake and within BLE range.

Live PC capture remains limited to ten minutes. Stored copying has no overall ten-minute wall/decoded-audio stop, but journal, audio-part, parser, queue, page-count, and disk bounds remain. A five-second RX stall, manual stop, disconnect, hole, unsupported page, or failed storage/authentication is partial. There is no source-proven arbitrary page seek or cursor-based resume, and no automatic erasure. Automatic retries and later manual copies take fresh snapshots and skip replayed pages only through authenticated local references. Full all-day/no-ACK firmware behavior still needs hardware validation; never release pages to force an incomplete transfer forward.

Empty or duplicate-only attempts create no fictitious audio. Their encrypted evidence remains without recurring generic recovery-failed alerts. No-audio sessions cannot play, transcribe, or export audio. Local journal recovery and authenticated-WAV metadata reconciliation do not need a connected pendant. A real playable WAV can remain usable after later source/index verification fails, but its incomplete/integrity warning must remain. Transcription does not repair packet loss or erase capture warnings.

## If copying stops at a five-minute part

A part boundary should not stop the whole transfer. New encrypted sources record the runtime reassembly timeline and bounded completed-ID checkpoint so independent verification agrees with live admission. Existing untimed sources are not rewritten or granted completeness. Try a fresh **Sync now** while keeping the originals. If it remains incomplete, promptly choose **Device → Stored recordings → Copy safe sync diagnostics** and retain the reason/counters. Queue-overflow and verification-time counters help distinguish remaining throughput pressure from source/audio/index failures. Synchronous verification still blocks the receiving loop; arbitrary burst throughput is not solved by this release. Never free pages to force an incomplete transfer forward.

## Brightness and optional device-space release

With no transfer active, choose a visible nonzero brightness and click **Apply brightness**, or **Restore 100%**. Moving the slider alone sends nothing; connection does not auto-apply it. The range is integer 1–100, not off/covert recording. **Last sent** is not measured optical brightness or confirmed persistence. Visible brightness control was confirmed on the user's v0.1.4 hardware.

Copying does not free pendant storage. **Free verified synced space** is a separate destructive action that removes a cumulative device-page prefix, not local files. It is not an erase-all command or a repair for a partial copy.

Only consider a correct complete copy of disposable test recordings after local playback/transcription. Every referenced encrypted source/WAV must remain. Before the exact-page native confirmation, the worker obtains fresh matched generation and storage status, authenticates all required parts, reconstructs raw page/hash proof, and re-decodes to the exact saved WAV. **Cancel is default.** After confirmation, it repeats full validation before an acknowledged cumulative release write. New later pages are excluded.

Missing/unmatched identity, changed generation/session/oldest pointer, incomplete coverage, or any missing/corrupt required source/audio blocks release. A playable part or corrected metadata does not authorize it. The path is implemented but **not hardware validated**; firmware identity requirements may keep it blocked. A GATT write alone does not prove reclaimed space: fresh status must show oldest beyond the released range or valid empty storage. Ambiguous results must not be blindly retried. Reset, reboot, unpair, erase-all, and rekey are absent.

**Do not release important recordings during long-copy/recovery testing.** Retain partial parts and failed journals, and copy safe numerical diagnostics.

## Local data and troubleshooting

Audio and library metadata use AES-256-GCM. Windows user-bound DPAPI wraps the key under `%LOCALAPPDATA%\UnWind`; Settings shows the private path. Each successful part retains immutable authenticated compressed Opus/raw `.source` and encrypted `.enc` WAV. Failed journals remain encrypted. Normal decoding, playback, and inference use memory rather than plaintext audio/transcript temp files.

OS paging/crash dumps, account malware, enterprise backups, and deliberate exports are outside that protection. Copying ciphertext to another Windows user/PC is not a supported recovery workflow; there is no password backup/rekey feature. Local deletion is not forensic SSD erasure, cannot remove exports/backups, and removes proof needed for future device release. User transcript edits remain authoritative.

**Copy safe diagnostics** uses fixed labels, counters, module/exit identifiers, and integer native codes, not raw IDs, private paths, keys, audio, or transcript text. Nothing uploads automatically. **Retry runtime** replaces workers without resetting/unpairing the pendant or deleting the library; finish active work first.

Closing the window keeps UnWind running in the tray; right-click the tray icon and choose **Quit UnWind** to exit, or turn off **Close to system tray** in Settings. There is no automatic recording restart or sleep-policy override. Windows 10 and every Windows 11 adapter/firmware combination remain unvalidated. Local LLM summaries, diarization, continuous live-stream transcription, cloud/mobile/LAN sync, general Bluetooth microphone inputs, and a broader beta release are deferred.
