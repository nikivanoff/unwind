# Pendant Local worker protocol — v0.1.5

The desktop uses private NDJSON stdio workers, not an HTTP server. `worker/core.py` owns Bluetooth/copy/capture/storage; `worker/transcription.py` owns local inference. `worker/main.py` supplies shared worker behavior and can run as `python -I -u worker/main.py`. Isolated Python adds only the worker's own script directory; user-site packages and `PYTHONPATH` are not enabled. The v0.1.2 process separation and main-thread pre-input-reader native/STT bootstrap are preserved.

v0.1.4 introduced copy-only stored acquisition, page capacity, manual nonzero LED writes, and a separate generation-bound cumulative release. v0.1.5 adds preferred-device startup reconnect, bounded long stored-copy parts, local recovery/metadata reconciliation, and capture-warning persistence. Copying and reconnection never release storage. Reset/reboot, unpair/rekey, clear-all, firmware modification, cloud inference, runtime model downloads, telemetry, mobile/LAN sync, and general Bluetooth microphone inputs remain absent. Mock BLE transports/synthetic audio are test-only.

## NDJSON and lifecycle

Each input line is UTF-8 JSON `{id:string,method:string,params:object}`. Responses are `{id,ok:true,result}` or `{id,ok:false,error:string}`; events are `{event:string,data:object}`. Stdout contains only complete protocol lines. Input lines are limited to 65,536 bytes, with at most 128 pending requests; duplicate active request IDs are rejected. Audio, keys, private paths, device identifiers, and transcript text are excluded from diagnostic errors/logs. Transcript segments appear only in the requested inference result.

`initialize {root,key_b64}` requires an absolute private root and a base64-encoded 32-byte AES key. It reports version/platform, real runtime dependencies/capabilities, initialization state, and recovery results. Core/BLE, capture/storage, and STT readiness are independent. Successful recovery includes session ID, decoded duration, frames, gaps, WAV format and encrypted envelope size; `recovery_error` leaves failed encrypted evidence in place. Recovery never establishes a complete device snapshot or grants release authorization.

`shutdown {}` fences transcription, finalizes received capture/copy data if possible, disconnects, replies, and exits. It is accepted before initialization. EOF follows durable shutdown handling. Forced termination cannot preserve a record not yet fsynced, and an authenticated durable prefix is not proof that missing device data was acquired.

## Bluetooth and safe diagnostics

`scan {}` scans with Bleak for six seconds. A recognizable Limitless/Pendant name or expected service UUID is a candidate signal, not GATT compatibility proof. An unobserved connection address requires a fresh scan. The UI prioritizes recognized candidates and collapses other advertisements.

`connect {address}` requests Windows pairing through `BleakClient(..., pair=True)`, validates the expected service plus writable TX and notifying/indicating RX, then subscribes. It does not start live streaming or batch download. Failure disconnects without reset/unpair/bond repair. Windows bonding is retained; there is no authentication bypass.

`bluetooth_progress {phase}` and `bluetooth_diagnostic` use allowlisted stages/categories, exception kinds, known pairing statuses and integer native codes. The `connect_and_services` stage reflects Bleak's combined link/GATT operation, not visibility into every WinRT step. Electron revalidates diagnostic labels before retaining/copying them. Capture diagnostics are numerical notifications/bytes, complete messages, parser errors, audio packets, decoded frames/seconds, decode errors, and gaps, plus stored-page counts. Zero frames does not imply zero notifications.

`disconnect {}` finalizes an active attempt, stops notifications and disconnects even if decoding fails. Link loss emits `device_lost` and attempts interrupted finalization. Electron can attempt startup reconnect only to a privately persisted, previously user-selected and successfully validated compatible device after core readiness. Absence is quiet; opt-out and deliberate disconnect are respected. Reconnection itself only subscribes and refreshes status. With auto-sync enabled, the running idle app may then start a new stored copy; it never starts live microphone capture, writes LED settings, or releases pages. PC stream stop/disconnect is not pendant microphone mute.

## Live capture

`start_capture {sessionId}` accepts a canonical UUID. The encrypted journal header/begin record is fsynced before command dispatch. The worker sends time sync, waits 400 ms, then explicitly enables proprietary BLE live mode. This settling sequence is not a proven fix for the user's silent live test. `capture` events are rate-limited to roughly twice per second; `seconds` is decoded audio duration, not continuous wall-clock coverage. Notifications are fenced to the owning attempt.

`stop_capture {}` drains queued packets, accounts for incomplete reassembly, fences late notifications, best-effort disables the PC stream, and finalizes encrypted mono 16 kHz PCM WAV when decodable frames exist. The result/event includes session ID, duration, frames, gaps, WAV format, encrypted `bytes`, reason, interruption state and `streamDisabled`. Main applies response/event idempotently. A write result is not a claim of microphone mute; failed disable does not itself mean received audio was lost.

**Live capture remains limited to 600 seconds of wall time or decoded audio. Stored copying has no overall 600-second wall/decoded-audio ceiling.** It rotates into bounded independently encrypted audio/source parts at safe complete-message boundaries, targeting about five decoded minutes. Per-part decode limits fail explicitly rather than silently trimming a stored page. Parser, journal, queue, page-count and disk bounds remain. No-audio failure is not saved audio; retained playable parts after later proof failure remain partial.

## Fresh status, capacity and identity

`get_device_status {}` queries command 21 and returns validated storage pointers/current session and `freePages`/`totalPages`. Queries are serialized and use bounded fresh-response waits; cached status is not a fresh snapshot. RX is PendantAllMsg field **5**, DeviceStatus storage field **5**, StorageState fields **1=oldest**, **2=newest**, **3=current session**, **4=free capture pages**, **5=total capture pages** [6] [7]. Partial/missing required fields must not become a fabricated empty state. A declared full response and valid empty-state semantics are distinct from absent proto3 scalar fields.

Capacity is `100 × freePages / totalPages` only for a valid report with positive total and `0 ≤ free ≤ total`. It is page-based, not exact bytes or hours remaining. The UI rejects stale/error/unknown capacity and warns at **10% or less free**. No response is unknown, not proof of empty storage.

Optional **GetDeviceInfo command 14** has an empty submessage. RX PendantAllMsg field **1** DeviceInfo contains **device ID 1**, **storage instance 5**, **storage run 6**, and **factory-reset ID 16**. These values must actually be present and validated; BLE address, guessed firmware, timestamps, or page indices alone are not generation identity [6] [7]. The release contract additionally requires the response request ID to match the fresh outstanding request and the current connection epoch. An unmatched/unsolicited/stale response cannot authorize release.

Source clients report that some firmware may omit request-ID echo. Pendant Local's release gate deliberately does not relax to that fallback. Missing generation identity may permit copy-only acquisition but **blocks release**. Raw generation identifiers remain inside encrypted storage, not copied diagnostics. Fresh validated StorageState, not cached DeviceInfo oldest/newest pointers, governs page-range and release decisions.

## Stored-copy state machine

`start_sync {sessionId}` is the worker operation behind **Copy stored recordings**. It is mutually exclusive with live capture; the desktop also fences competing operations/inference. The protected sequence is:

1. Optionally obtain fresh matched generation information. Invalidate an old release candidate and create/fsync an encrypted journal, recording validated identity when available.
2. Request fresh storage status and snapshot inclusive range `[oldest,newest]`, current session and expected count `newest − oldest + 1`. A validated empty state creates no fictitious recording. Reject invalid/unbounded ranges; the page-count ceiling is 100,000, not a promise to download that many.
3. Send command **8 `{1:1,2:0}`** once to request pushed stored pages. It has no start/end/offset/seek parameter. Copying, cancellation, error handling and recovery **never dispatch command 7**.
4. Encrypt, append, flush and **fsync raw accepted RX notifications before reassembly/parsing**. Oversize/queue/fragment loss is accounted as failure/gaps; the app cannot promise preservation of packets it did not admit. Decode only complete known plaintext audio containers, with bounded queue, protobuf/fragment, journal, page and PCM limits.
5. Track every expected page, its identity/hash, verified decode or authenticated existing source reference, duplicates and unsupported/conflicting/error pages. Seeing the newest/highest page is insufficient: completion requires a fully contiguous expected range with no gaps, parser/storage errors, unsupported pages or failed cleanup/finalization.
6. Fence late callbacks and best-effort send command **8 `{1:0,2:0}`** to stop batch mode, not to mute the recorder. Finish durable original source/WAV/index data. Final results include `mode:'stored'`, `complete`, `partial`, `coverageVerified`, `pages`, `duplicatePages`, `rangePages`, `unsupportedPages`, frames/duration/gaps, reason and batch-disable status as applicable.

An idle stop (five seconds without RX), manual stop, disconnect, encrypted/undecodable page, hole/conflict, or failed storage/authentication is not full copying. A readable partial derivative remains with a warning. Validated empty and fully authenticated duplicate-only outcomes create no fictitious WAV. There is no overall ten-minute stored-copy timer; the live timer remains. Remembered indices alone do not establish custody.

There is no source-proven arbitrary seek, cursor-based resume, or automatic erasure. Automatic retries and explicitly started later attempts obtain fresh status and may replay old pages. Full-backlog no-ACK transfer, restart position, active-recording stalls and firmware flow-control windows remain hardware-unknown [4] [8]. Long stored parts remove the application recording-duration ceiling, not radio/firmware limitations; do not bypass custody gates to force progress.

### Application-owned foreground polling

The running Electron app owns automatic stored-sync polling; no scheduled task, Windows service, machine wake or closed-app process is installed. Default checks are two minutes with opt-out/cadence settings. The policy only targets the previously user-selected validated preferred pendant, respects intentional disconnect, readiness, suspension, manual operations, playback, inference and pause, and never dispatches live/LED/release commands. Fresh pre-sync page boundaries from a completed copy may suppress unchanged batches; periodic rechecks avoid equating unchanged pointers with immutable speech. Partial/error outcomes back off instead of overlapping or looping rapidly. Manual Sync now remains available. Background copies use the existing snapshot/custody/dedup/parts path; no page seek or deletion is added.

### Stored part result contract

The capture root UUID remains stable. `capture_segment` carries `{sessionId:root,part:{sessionId:partUUID,partIndex,duration,frames,gaps,audioFormat:'wav',bytes},complete:false}` for a completed audio part. Final stop results include `parts` with per-file metadata; aggregate duration/frames must not be stamped over the root part WAV's own duration/size. Capture progress is cumulative. The transfer safety budget is 8 GiB admitted raw RX and 4096 physical parts, not a ten-minute duration limit; per-part journal hard limit remains 64 MiB with a 32 MiB rotation target. The retained verification cache is bounded to 32 MiB/four sources. Electron persists `groupId`/part index and shows individual audio parts. An encrypted native `.capture-parts.enc` catalog records membership before finalization, covering a lost segment event. `initialize` returns at most 256 `finalizedParts` and `partsCursor`; `list_audio_parts {cursor,limit:1..256}` returns metadata with `nextCursor`. Missing sessions are restored as local interrupted records, never as completed snapshot/release proof. A part is not an original recording-boundary claim or full-snapshot success. Every required part must independently authenticate/replay before indexing/release; no weaker proof is introduced by splitting.

### Stored wire layout and audio classification

```text
BLE wrapper field 4: complete reassembled payload
  PendantAllMsg / PendantMessage field 2: StorageBuffer
    field 2: session; field 3: run; field 5: flash page index
    field 6: raw FlashPage; field 7: flash page error
      FlashPage field 1: timestamp; field 2: uptime
      repeated field 3: Chunk
        field 1: offset; field 2: Audio
          known plaintext codec fields 4/5
          field 13: encrypted beamformed audio (unsupported without key)
```

The strict full-envelope path is **`2 → 6 → 3 → 2`**, also supported for source-grounded live RX [3] [5] [6]. BLE wrapper index, request ID and flash page index are separate quantities. Diagnostic/control pages and opaque encrypted bytes are not apparent Opus. Encrypted audio is retained without pretending it decoded; enrollment/rekey/reboot is not automatic recovery. Recording flags/session markers are preserved but are not independently proven user-recording boundaries.

## Persistent dedup and release proof

`.sync-index.enc` is an atomically written/fsynced AES-GCM page-reference index. References bind device/generation when validated, storage session/run, page index and raw hash to an original source session and source hash. A replay counts as stored only after reopening/authenticating its referenced `.source` and `.enc`, proving the raw page and recorded Opus sequence and reproducing the saved WAV. Missing, tampered, conflicting or unverifiable references do not suppress a new copy. Empty/duplicate-only results must not create a fake audio derivative.

`.sync-release.enc` is a separate atomically written/fsynced **encrypted generation-bound ledger**, not permission derived from a greatest-seen page or the UI alone. Only a completed, contiguous, nonempty, same-generation snapshot with all page references verified is eligible. Raw notifications are reassembled again, page metadata/hash is proved, each source/WAV is authenticated, and retained Opus is re-decoded to **exact byte equality with the saved WAV**. Merely checking that a WAV header opens, a file exists, or some frames decoded is insufficient. Recovery/partial imports cannot manufacture a completed ledger.

### Explicit verified release

`preview_release {}` obtains fresh matched generation information and fresh storage state, then fully revalidates the candidate and every source/WAV/page proof. It returns either a fixed safe blocking reason or an exact inclusive oldest/through-page range, current session and page count. The device generation, oldest and current session must still match the copied snapshot. Fresh newest may have advanced, but cannot regress below the copied boundary; **new later pages are excluded**.

Electron exposes this only as **Free verified synced space**, separate from copying. A native warning dialog names the exact page count/range, with **Cancel as default and escape action**. It warns that removing that cumulative device prefix is permanent while local originals/audio must remain available. Transcription is a user hardware-check step, not raw-custody proof; the app requires ongoing work to finish before release.

`release_synced {expectedOldest,expectedThrough,expectedSession}` performs the **entire fresh generation/state/source/WAV/page/hash/re-decode validation again after user confirmation**, verifies the exact previewed scope, then sends command **7** with inner uint32 **1=older_than_or_equal_to_index**. This permanently frees/deletes the cumulative prefix through that page; it is not a targeted single-recording erase or harmless transport receipt [3] [4] [6]. Dispatch requires a TX characteristic supporting acknowledged GATT writes and **`write_gatt_char(..., response=True)`**; there is no write-without-response fallback for destruction.

A successful GATT write is **not** semantic deletion confirmation. The result starts `confirmed:false`; a subsequent fresh valid storage response must show `oldest > throughPage` or verified empty storage before confirmation. Refresh capacity and compare readings. An attempted release does not create automatic/blind retry permission. Missing/unmatched identity, changed generation/pointers/session, deleted/corrupt local source/audio, partial coverage or failed proof **blocks command 7**. No clear-all command **25**, reset **10**, reboot **11**, unpair **15**, or key change **28** is used [6] [7].

**This protected release path has not been hardware validated.** Required identity fields/request matching may be unavailable on the user's firmware, leaving the action blocked even after playable copying. It is neither an always-disabled placeholder nor guaranteed available/reliable on every pendant. Use only correctly copied disposable recordings for initial testing.

## LED control

`set_led_brightness {brightness}` accepts integers **1–100**, rejects zero/nonintegers/out-of-range values, and requires a connected idle device. Command **26**, inner varint **1=brightness**, is source-backed [3] [6]. The result is `lastSentBrightness` with `confirmed:false`. The UI requires **Apply brightness** or **Restore 100%**; moving the slider does not send, and reconnect does not auto-apply.

Omi's getter is cached-only. The schema defines optional DeviceStatus LED field 4, but missing/default values are not measured brightness [6]. Last sent is not calibrated optical percent, persistence or device-confirmed state. Keep the indicator visibly functioning. Visible brightness changes were seen on a physical pendant; general firmware support/persistence remain unvalidated.

## Audio envelope and retained journal/master

Imported audio and WAV derivatives retain the interoperable envelope:

```text
b'PLOC1' || random_nonce[12] || AES-256-GCM(ciphertext || tag[16])
AAD = b'pendant-local:audio:v1'
key = the 32 decoded bytes from initialize.key_b64
```

Authentication precedes playback/inference/export. Electron owns Windows DPAPI wrapping, encrypted library metadata and authoritative session/deletion epochs. The v0.1.3 app ID, Local AppData location, key and audio format are unchanged.

`{uuid}.journal` has a 38-byte header `b'PLOCJ1' || UUID[16] || random[16]`. Each record is `length_be32 || nonce[12] || ciphertext_and_tag`; encrypted length is 28–65,536 bytes. AAD chains the exact header, uint64 big-endian record sequence and previous 16-byte tag (initially zero). Compact encrypted JSON records include `begin`, raw `notification`, original compressed `opus`, `gap`, and stored-page/generation metadata. The journal ceiling is 64 MiB; RX payloads are limited to 4 KiB. Every append is flushed/fsynced before parse/frame accounting. Record counters/packet bytes remain encrypted; the file header exposes only local UUID/random metadata, not PCM/transcript.

In v0.1.6, new notification records also retain `at`, the exact monotonic clock supplied to runtime reassembly. `Reassembler.push_record` strictly validates record shape, finite nonnegative monotonic ordering, and rejects mixed timed/untimed streams. Independent source replay uses the authenticated capture clock, not verifier speed. Legacy untimed sources retain their prior semantics; missing timing is never invented. A source-verification regression reproduced exactly one 300.9s part before a reused-ID mismatch on the original code.

Each new stored part begins with a `reassembly_checkpoint` containing at most 128 completed ID/time pairs. It is accepted only before notifications and validated for unique uint32 IDs and finite ordered times. No pending fragments, raw payload, or decoder state is seeded. This reproduces runtime suppression of delayed prior-part duplicates without allowing a page or pending message to span source files. Fresh independent Opus re-decode and exact WAV equality remain required.

WAV is built in bounded RAM, encrypted to `.enc.tmp`, flushed/fsynced and atomically renamed to `.enc`. **Successful finalization retains the journal as immutable `{uuid}.source`**, preserving original compressed Opus and raw RX; it is not discarded after WAV creation or transcript edits. `.source` is not routinely scanned as unfinished recovery work. Failure retains the encrypted journal; a completed source is removed only by explicit local deletion. POSIX directory metadata is fsynced; Windows lacks a portable directory-fsync equivalent, but file fsync precedes replacement.

Recovery authenticates chained records and replays durable Opus without decoding raw RX twice. Intentionally empty/duplicate evidence is retained without a generic audio-recovery-failed alarm; malformed/authentication failures still warn. Existing authenticated playable WAVs are not replaced by failed recovery. `inspect_audio {sessionId}` returns authenticated local WAV duration/format/encrypted size without BLE; Electron uses this to reconcile stale 00:00/0 B metadata, not to establish full coverage or release authority. A torn suffix is not missing-page reconstruction, and durable-prefix recovery is not complete device custody.

Canonical UUIDs prevent arbitrary paths. Journal presence/identity, local deletion tombstones and main-process metadata epochs fence late writes/recovery/results. Explicit local deletion removes source/audio/journal and invalidates the reference needed for future release; SSD deletion is not forensic erasure. No persistent plaintext PCM/audio/transcript worker temp file is needed. Paging/crash dumps, account malware, backups and deliberate exports are outside this guarantee.

## Local transcription and missing-audio guards

`transcribe {sessionId,modelPath,language:''}` authenticates/decrypts `.enc` in memory, resamples mono 16 kHz, and runs faster-whisper CPU INT8 with an existing absolute local model directory and `local_files_only=True`. Required files are nonempty `model.bin`, `config.json` and `tokenizer.json`; model IDs/URLs/GGUF are rejected. Language is empty for automatic detection or a supported lowercase language code. Progress is numerical; the response contains timestamped segments, duration and installed model basename.

v0.1.7 automatic jobs add `resourceProfile:'background'`: one CPU inference thread and one inference worker, retaining CPU INT8 and beam size 5. Omitted profile or explicit `'manual'` keeps prior manual behavior; other values reject before audio reads. A bounded single-model cache revalidates installed files and keys reuse by resource configuration and bounded file-stat signatures; it retains no queue-wide PCM or transcription history. Native calls remain local and single-job, with the transcription main-thread bootstrap and non-numerical core unchanged.

Electron enrolls newly finalized playable stored parts in encrypted library metadata and schedules one automatic STT job at a time. Both manual and automatically polled stored copying feed it; import/live/empty/duplicate evidence and a blanket historical sweep do not. The first root part can be transcribed from its finalized local WAV while the stored group continues capturing. Transcription state is independent of root transfer status, warning flags and completion authority. Queue restart, opt-out, explicit cancellation/failure, edited transcripts and deletion tombstones are fenced. Manual inference takes priority only after prior native work actually drains; auto inference never calls the copy-preemption helper or silently stops BLE transfer.

`cancel_transcription` acknowledges the cancellation fence, not native-thread exit. The additive `drain_transcription {}` RPC shields and awaits actual inference completion, rechecks task identity, consumes private inference errors, and returns `{idle:true}` only after the barrier. Canceling the drain request does not detach/cancel its inference task. Core rejects all STT RPCs. Electron keeps busy/draining state until this barrier; an unavailable or timed-out barrier instead requires confirmed child termination before replacement work. Ordinary cancellation can retain the cached model. Explicit manual re-transcription remains available for unchanged unedited completed results, including silence, while late transcript changes are fenced.

Inference cancellation advances an epoch and fences stale progress/results. Deleted/replaced audio and authoritative edits cannot publish late results; a new model request waits for cancelled work to drain. Imports/playback files are limited to 50 MiB, decoded imported inference to two hours. Stored long-copy parts keep individual files bounded. Capture-integrity metadata is separate from transcription processing; a successful transcript cannot repair packet loss or clear an incomplete-copy warning.

No-audio sessions cannot play, transcribe or export audio. Retained encrypted raw evidence is not itself a saved playable recording. Missing/corrupt audio produces a redacted error rather than a filesystem-path leak. Explicit transcript/metadata export is distinct from audio export and creates plaintext only after the user's destination/confirmation flow.

## Parser bounds and validation status

Protobuf varints must terminate, fit uint64 and be canonical. Duplicate/mistyped recognized wrapper fields, missing count, invalid fragment bounds and truncated fields are rejected. Maximums are 4 KiB/notification, 64 fragments/message, 64 KiB/reassembled message, 32 pending messages and 256 KiB pending fragment bytes. Incomplete reassembly expires after three seconds; conflicting duplicates drop the message, identical duplicates are ignored. Immediate replay suppression is bounded to 128 completed messages/three seconds. The notification queue is bounded; overflow becomes a gap, not silently successful capture.

Audio nesting is bounded to eight levels and 256 extracted packets/payload. Known observed leaves use 10–200 bytes and TOCs `b8`, `78`, `f8`, `b0`, `70`, `f0` [2] [3] [5]. The proven full envelope and validated top-level field-4 fallback are supported without arbitrary malformed-byte marker scanning. Gaps count conservative loss/error incidents, not exact missing audio time; lost silence is not fabricated.

Capture outcomes now optionally include finite `failureReason {phase,category,partIndex}` and bounded numeric `queueOverflows`, `queueHighWater`, `verificationMs`. Electron strictly allowlists these and maps failures to fixed safe reason/action text in polling and clipboard diagnostics, never arbitrary exception strings. Source/index/queue errors cannot become successful custody or be double-counted through asynchronous event races. Synchronous part verification still blocks the receiving loop; a threaded callback-burst test establishes overflow behavior, not the user's physical throughput.

Protocol goldens are source-generated layout fixtures, not microphone recordings; synthetic libopus fixtures are real codec tests but not hardware speech. Software tests/mocks, real offline file inference and structural Windows packaging do not prove physical Windows BLE audio or release behavior.

Tested on Windows with a physical pendant: runtime, scan, pairing and connection, stored speech, live capture/playback, local transcription, and visible LED control. Firmware versions vary; community live-inert reports are not a diagnosis of a given pendant. Avoid resetting or unpairing a working pendant.

## Source provenance and licensing

The original reviewed Omi snapshots were SHAs `31a07230bb2f7cdbb44bd03f952335f9692faf8d` and `506592ee45749a9dbf60e7099a7d5ce9b949b4b5`. The v0.1.4 source review additionally used Omi SHA `d07f2ce65b2aff75843b7eecb19086f4ad14f571`, MAkcanca/pendant-cli SHA `5e0eace94042096a74944861cc4d60060cd3aa8f`, and the no-delete downloader pinned below. These are third-party reverse-engineered sources, not vendor specifications or certification. Auto-delete CLI/native drain loops are not a safe implementation template: fsync alone does not prove contiguous/decode-verified custody.


Omi's MIT license is **Copyright (c) 2024 Based Hardware Contributors** [9]. Its complete permission/disclaimer notice remains in `worker/LICENSE.OMI` and applies to adapted protocol portions and copied golden fixtures. Retain it in packaging. Project MIT, PyAV/FFmpeg/libopus, Bleak, faster-whisper/CTranslate2, Chromium and model licenses/notices must all be reviewed/preserved separately.

## References

[1]: https://raw.githubusercontent.com/BasedHardware/omi/31a07230bb2f7cdbb44bd03f952335f9692faf8d/app/lib/services/devices/models.dart "Pinned Omi UUIDs"
[2]: https://raw.githubusercontent.com/BasedHardware/omi/31a07230bb2f7cdbb44bd03f952335f9692faf8d/app/lib/services/devices/connectors/limitless_connection.dart "Original pinned Omi live protocol"
[3]: https://raw.githubusercontent.com/BasedHardware/omi/d07f2ce65b2aff75843b7eecb19086f4ad14f571/app/lib/services/devices/connectors/limitless_connection.dart "Pinned current Omi live/stored/LED commands and parsers"
[4]: https://raw.githubusercontent.com/BasedHardware/omi/d07f2ce65b2aff75843b7eecb19086f4ad14f571/app/lib/services/wals/flash_page_wal_sync.dart "Pinned Omi stored sync, pointer-based continuation and guarded cumulative release"
[5]: https://raw.githubusercontent.com/BasedHardware/omi/d07f2ce65b2aff75843b7eecb19086f4ad14f571/app/test/unit/limitless_golden_test.dart "Pinned Omi full-envelope live test and protocol goldens"
[6]: https://raw.githubusercontent.com/MAkcanca/pendant-cli/5e0eace94042096a74944861cc4d60060cd3aa8f/proto/server.proto "Pinned command/status/identity schemas and cumulative DeleteFlashPage"
[7]: https://raw.githubusercontent.com/MAkcanca/pendant-cli/5e0eace94042096a74944861cc4d60060cd3aa8f/proto/flash_page.proto "Pinned plaintext/encrypted FlashPage schema"
[8]: https://raw.githubusercontent.com/girlflipwebsite-spec/limitless-pendant/e71a0810d5798726c8f797d40dca712d13c1f930/pendant/ble_client.py "Pinned no-delete downloader and GATT write-with-response observation"
[9]: https://raw.githubusercontent.com/BasedHardware/omi/31a07230bb2f7cdbb44bd03f952335f9692faf8d/LICENSE "Pinned Omi MIT license"
[10]: https://raw.githubusercontent.com/BasedHardware/omi/d07f2ce65b2aff75843b7eecb19086f4ad14f571/app/test/fixtures/limitless_golden/encoders.json "Pinned command golden vectors"
[11]: https://raw.githubusercontent.com/BasedHardware/omi/d07f2ce65b2aff75843b7eecb19086f4ad14f571/app/ios/Runner/Limitless/LimitlessFlashDrainEngine.swift "Pinned fsync-before-ACK precedent, not a complete contiguous custody proof"
[12]: https://aldrinjenson.com/posts/limitless-pendant-second-life/ "Third-party firmware 1.1.20 local stored-retrieval report"
[13]: https://raw.githubusercontent.com/BasedHardware/omi/506592ee45749a9dbf60e7099a7d5ce9b949b4b5/app/lib/services/devices/connectors/limitless_connection.dart "Previously reviewed newer Omi Dart snapshot"
[14]: https://raw.githubusercontent.com/BasedHardware/omi/31a07230bb2f7cdbb44bd03f952335f9692faf8d/app/test/fixtures/limitless_golden/encoders.json "Original pinned Omi encoder vectors"
