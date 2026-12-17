# How UnWind works

> **UnWind is an independent project. It is not affiliated with, endorsed by or supported by Limitless.**
> It talks to a Limitless pendant you own, over Bluetooth, on your own PC. Everything it knows about the pendant
> came from reading open-source clients and from watching real hardware.

UnWind (named Pendant Local until 2026-12-02) is a local-only Windows app: Electron + React for the desktop, a
Python worker for Bluetooth, copying, storage and transcription. It replaces the Limitless app, which stopped
working when Limitless shut down on 2026-12-01. It copies the pendant's stored audio to the PC, transcribes it
locally, and offers search, an Ask chat over a local model, calendar and meetings.

This document is for contributors and forkers. It explains how the hard problems were solved and where each
solution lives. Each section gives the problem, what we learned about the hardware, the solution, and the code.

Code paths are relative to the repository root. The worker speaks NDJSON over stdio to Electron, not HTTP
(`docs/PROTOCOL.md` → "NDJSON and lifecycle"). Note that `docs/PROTOCOL.md` was written at v0.1.5 and parts of it
(for example "no automatic erasure" and "command 28 is never used") describe the app before automatic freeing and
opt-in pendant encryption existed. Where this document and that one disagree, the code is the authority.

---

## 1. Talking to the pendant

### Problem

The pendant speaks a private protobuf protocol over one Bluetooth LE service. There is no public spec, the
pairing is fragile, and some commands destroy data or pairing.

### What we learned about the hardware

- The pendant exposes one service with a write characteristic (TX) and a notify characteristic (RX).
  The UUIDs are in `worker/protocol.py` (`SERVICE_UUID`, `TX_UUID`, `RX_UUID`).
- It needs a Windows bond. Skipping authentication or clearing the bond is not an option
  (comment in `worker/main.py` `Worker.connect`).
- A pendant that Windows already holds connected does not advertise, so a scan cannot find it after a drop.
- Every message is wrapped in a small envelope and may be split into fragments. The pendant numbers its replies
  and its page stream from the same small counter, so the same message index is reused.
- Protobuf omits zero-valued fields. The pendant numbers its reply to each stored-copy request 0, so that
  notification arrives with no index field at all. Treating that as malformed marked every copy incomplete
  (comment in `worker/protocol.py` `parse_packet`).

### Solution

**Discovery and connection.** `Worker.scan` (`worker/main.py`) runs `BleakScanner.discover` for six seconds and
marks a device compatible if it advertises the service UUID or has "limitless" or "pendant" in its name. That is
a candidate signal, not proof. `Worker.connect` creates a `BleakClient` with `pair=True` on Windows, connects,
then refuses the device unless it exposes the service, a writable TX and a notifying RX. It then subscribes to RX
and does nothing else: no live stream, no mode change. For the app's own previously validated pendant
(`preferred: true`) it connects by address even when the scan did not see it, and the service check still
applies. A failed connect only disconnects; it never resets, unpairs or repairs a bond.

**Framing.** `worker/protocol.py`:

| Layer | Fields | Code |
|---|---|---|
| BLE wrapper | 1 index, 2 fragment seq, 3 fragment count, 4 payload | `ble_wrapper`, `parse_packet` |
| Request ID | field 30 `{1: request_id, 2: 0}` appended to commands | `request_data` |
| Reassembly | fragments joined by index; bounded pending, buffer, TTL | `Reassembler.push` |

`parse_packet` defaults a missing index or seq to 0 and requires count and payload. `Reassembler` bounds memory
(`MAX_PENDING`, `MAX_BUFFER`, `FRAGMENT_TTL`), rejects conflicting fragment counts and conflicting duplicate
fragments, and remembers the fragment count of each completed message, so a later message reusing the same index
with a different count is treated as new instead of a repeat. It also records `last_ordered`: whether the message
arrived as fragments 0, 1, …, n−1 in order (used in section 3).

**Commands we send.** Each is an encoder in `worker/protocol.py` that writes a field of the pendant's server
command message:

| Field | Meaning | Encoder | Used for |
|---|---|---|---|
| 6 | set current time (ms) | `time_command` | clock sync after connect (`Worker.sync_clock`) |
| 7 | delete flash pages older than or equal to an index | `release_command` | only the release proof (section 3) |
| 8 | mode: `{1: batch, 2: live}` | `batch_command`, `stream_command` | stored copy on/off, live stream |
| 11 | reset device (reboot) | built in `Worker.restart_device` | mic-fault restart (section 5) |
| 14 | get device info | `info_command` | storage generation identity, device audio key |
| 21 | get device status | `status_command` | storage pointers, free/total pages |
| 26 | LED brightness 1–100 | `led_command` | user's explicit Apply |
| 28 | set server public key | `server_key_command` | opt-in encryption (section 4) |

**Commands we never send:** 10 factory reset, 15 unpair, 25 clear storage. Field 7 is sent only by the release
path. This is a project invariant, and `Worker.restart_device` enforces it at the
byte level: it checks that the payload starts with `0x5a 0x00` (field 11, empty body) and refuses anything else,
noting that a factory reset would start with `0x52`. The reboot keeps pages, pairing and the device key, and bumps
the storage run.

**Fresh, matched replies.** Status and device-info queries go through `Worker.query_control`, which uses a separate
`Reassembler` and parses replies with `parse_status`, `parse_device_info` (`worker/sync.py`). Device info is
accepted only if its request ID matches the outstanding request on the current connection epoch
(`docs/PROTOCOL.md` → "Fresh status, capacity and identity").

---

## 2. Copying stored audio

### Problem

The pendant records continuously to flash and must be emptied onto the PC. There is no seek, no cursor and no
"resume from page N".

### What we learned about the hardware

- Storage is a ring of **flash pages**. Status reports `oldest`, `newest`, the current recording session, free and
  total pages (`parse_status`; field layout in `docs/PROTOCOL.md` → "Fresh status").
- Command 8 with batch on has no start, end or offset. **Every copy streams the whole pendant** from oldest to
  newest (`docs/PROTOCOL.md` → "Stored-copy state machine"; `Worker.discard_redundant_part` docstring).
- A stored message holds a `StorageBuffer` with session (2), run (3), flash page index (5), the raw `FlashPage`
  (6) and an optional page I/O error (7). A `FlashPage` carries field 1 = wall clock in Unix epoch ms and field 2 =
  uptime since boot, then repeated chunks, each with an offset and audio (`worker/sync.py` `storage_buffers`,
  `page_clock`; wire diagram in `docs/PROTOCOL.md` → "Stored wire layout").
- Not every page has audio. Many hold only firmware logs, battery, recording and storage events ("status-only"
  pages).
- A reboot (or a flat battery) only bumps the **storage run**. Device ID, storage instance and factory-reset ID stay
  the same, so pages copied before the reboot are the same pages (`worker/sync.py` `restart_namespaces`).
- The newest page is the one the pendant is still writing. On 2026-11-30 it was the only missing page of every copy
  (comment in `Worker.finish_stored`).
- Firmware 1.1.20 reports an oldest page it has never sent (`Worker.note_absent_oldest`).

### Solution

**Snapshot, then stream.** `Worker.start_sync` (`worker/main.py`) reads device info (optional: a copy without it
is allowed but can never free space), re-arms encryption if enabled, invalidates the old release candidate, asks
for fresh status, builds a `Snapshot` (`worker/sync.py`) of `[oldest, newest]`, and sends batch-on. Pages outside
the snapshot range are ignored.

**Durable before parsed.** `Worker.process_notification` appends each raw RX notification, with its monotonic
time, to an encrypted, fsynced journal **before** parsing it. The journal format (chained AES-GCM records) is in
`docs/PROTOCOL.md` → "Audio envelope and retained journal/master"; code in `worker/storage.py` `Journal`.

**Per page.** `Worker.process_stored_message` computes a page identity with `page_identity` (`worker/sync.py`):
a SHA-256 over the device namespace, session, run, page index and the SHA-256 of the raw page bytes. Then:

- same index seen with a different identity or hash in this snapshot → unsupported (conflict);
- identity already held (this copy, the dedup index, or an earlier storage run) → counted as a duplicate;
- status-only page, or a page whose only audio was damaged on the pendant → held, counted as copied;
- encrypted audio with no key, or no playable packet → received but unsupported;
- otherwise the Opus packets are journaled and decoded, and the page clock goes into the part's timeline.

**Five-minute parts.** `Worker.stored_rotation_due` rolls a new part at `STORED_PART_SECONDS = 300` decoded
seconds or a journal size target, only between whole messages. Each part is finalized to an encrypted WAV
(`.enc`) plus the immutable journal kept as `.source` (original Opus and raw RX). Parts that journaled no page of
their own are deleted (`Worker.discard_redundant_part`); before v0.2.9 these cost about 75 MB per idle sync.

**Dedup across restarts.** `EncryptedIndex` (`worker/sync.py`, file `.sync-index.enc`) maps page identities to
the source that holds them. After a pendant reboot, `process_stored_message` also looks the page up under up to
`MAX_RESTART_RUNS` earlier storage-run namespaces (`restart_namespaces`), matching only byte for byte. A strict
copy (no lost fragments) anywhere wins over a tolerant one. Cleared storage or a factory reset changes the
namespace and never matches.

**Older duplicates.** `worker/duplicates.py` (`find_duplicates`, `earlier_strict_copy`) finds parts whose every
page is held by a kept part of the same pendant storage, and `worker/evidence.py`
(`prune_redundant_evidence`) removes sealed audio-free sources whose pages are all journaled by a kept source.
Both match byte for byte; neither touches a part the dedup index or release ledger names.

**When a copy stops.** `Worker.snapshot_received` stops on `covered` (every page held) or `received` (every page
arrived, some unreadable). Otherwise the copy ends on idle (five seconds without RX), disconnect or manual stop.
`Worker.finish_stored` reports `complete` only for full coverage with no gaps, parser errors or unsupported
pages. If the **only** missing page is the pendant's newest, it adds `openPageOnly`: the copy still counts as
partial and the next copy reads that page.

**Timestamps.** `page_clock` reads the page wall clock and uptime. `Worker.sync_clock` sets the pendant clock
after each connect. `worker/timeline.py` builds each part's `[[offsetSeconds, epochMs], …]` timeline. Timelines
are descriptive metadata, never proof of custody.

---

## 3. Proving a copy before freeing it ("release proof")

### Problem

The pendant fills up. Freeing space is permanent, so UnWind must never free a page unless the PC provably holds
that page's exact bytes.

### What we learned about the hardware

- Command 7 (`DeleteFlashPage`) takes one number and deletes **every page up to and including it**. It is not a
  targeted erase (`docs/PROTOCOL.md` → "Explicit verified release").
- Firmware 1.1.20 erases a bounded chunk (about 4,500 pages) per delete and then reboots. Until its oldest page
  passes the released page, it keeps reporting the old oldest and streaming the deleted pages again
  (`Worker.continue_release`, `Worker.effective_status` docstrings).
- A successful GATT write is not confirmation of deletion.
- Bluetooth drops a page or two out of roughly 15,000 on almost every full read, so a perfect full copy is rare
  while the pendant is full (`Worker.prove_release_prefix` docstring).
- Some pages carry encrypted chunks that can never be read: one chunk failing authentication beside good ones, or
  an authenticated chunk whose plaintext is not valid Opus. These were read identically many times and blocked
  every release (2026-11-30; `worker/sync.py` `page_audio_and_encrypted`).
- On 2026-11-27 a free (a large flash erase) during a conversation was followed by the mic failing
  (`electron/main.cjs` `autoFreePendant` comment).

### Solution

**Byte-for-byte proof per page.** `EncryptedIndex.authenticated` (`worker/sync.py`) proves one page reference
from scratch:

1. The source's SHA-256 matches the reference; its journal authenticates with no torn tail.
2. Its single `sync_generation` record names an allowed namespace (this storage generation or an earlier run).
3. `source_raw_pages` replays the raw notifications through a fresh `Reassembler` and rebuilds every page; the
   page's identity and raw hash must be among them, with matching session, run and index.
4. All Opus packets in the source are re-decoded and the result must equal the saved WAV **byte for byte**
   (`decoder.finish() != wav` fails the proof).
5. The page's own packets must appear in sequence in the source's packet list. A status-only page (or one whose
   only audio was pendant-damaged) is proved by the rebuild and its classification alone.

File fingerprints are taken before and after; any change or a deletion tombstone fails the proof.

**In-order fragment rule.** A message whose fragments did not arrive as 0..n−1 could be a splice of two
messages that reused one index. `Worker.process_notification` never journals pages from such a message (it counts
a gap; the next copy asks again), and `source_raw_pages` in strict mode rejects a source containing one.

**Strict versus tolerant.** At copy time the index runs with `tolerate_gaps = True`: a lost fragment drops only
that message, and every returned page is still rebuilt byte for byte. Release proof uses a strict index, which
rejects any source with notification gaps. Pages held only by a source with transport loss are tracked in
`cap.transport_loss_pages` and never count toward a release.

**The ledger.** `ReleaseLedger` (`worker/sync.py`, file `.sync-release.enc`, AES-GCM, atomic write) holds one
candidate: storage generation, binding, device hash, the snapshot range, and a page reference for every page in
the range. `ReleaseLedger.verified` checks its exact shape, that page indexes run contiguously from oldest to
newest, and that every reference is in the index and passes `authenticated`. `start_sync` clears it first.

**Proven-prefix release.** After a full verified copy, `Worker.finish_stored` saves the whole range as the
candidate. After an incomplete copy, `Worker.prove_release_prefix` walks up from the oldest page while each page
is held, received, not unsupported and not transport-loss, and saves `[oldest, N]`. Everything after the first
unproven page stays on the pendant. If the reported oldest page is one the pendant has never sent in at least
`ABSENT_OLDEST_MISSES` (3) full reads (`Worker.oldest_never_sent`), the prefix may start one page later.
`Worker.note_release_check` writes page numbers only (never content) to `.last-release-check.json` explaining
the first unproven page.

**Pendant replies never hold the worker.** Every worker request runs under one lock, and a pendant request first
waits for earlier replies to be handled (`Worker.drain_queue`). That wait is bounded (`QUEUE_DRAIN_SECONDS`, 15 s),
and a stopped reader (`Worker.consume`) is restarted first. One reply or notification that fails unexpectedly is
skipped, not fatal to the reader, and a control request waiting on it fails at once. Each such fault is written to
`.worker-faults.json` (place, exception type, file:line, time; last 20; never content). Before 0.3.18 one such
failure held the lock forever and stopped every check, reconnect and copy (2026-12-16).

**Long requests and who holds the worker.** A request line may be up to 16 MB (`MAX_LINE`, the same bound as the
app's reply limit); a longer one is refused under its own id ("Request is too large"), so the app's call fails at
once. Until 0.3.19 the limit was 64 KB and an oversized line was answered with no id, which the app could never
match: the cleanup request (every library id plus up to 5,000 kept ids) outgrew it on 2026-12-16 and paused sync
for its 15-minute timeout over and over. `.worker-busy.json` names the request holding the worker lock and those
waiting for it (`Worker.held`), and `.sync-status.json` lists the app's unanswered requests by name and age
(`waiting`); names and times only.

**Copy trace.** After every stored copy the worker appends a trace to `.copy-trace.json` (last 10 copies, 300 parts
each): the stop reason, totals and, per 5-minute part, its start time, seconds, notifications received, rate, packets
lost, queue overflows, longest wait between notifications and waits of 1 s or more (`Worker.trace_note`,
`trace_close_part`, `note_copy_trace`). A part owns the losses since the previous part closed, including those marked
while that part was sealed. Overflows or long waits at the losses mean the PC fell behind; a rate drop with neither
means the radio link lost them. Times and counts only.

**Damaged encrypted chunks.** `page_audio_and_encrypted`: once one encrypted chunk on a page authenticates with
a key on this PC, the key is proven for that page. Any other chunk on it that fails, or decrypts to non-Opus, is
pendant damage: skipped, the good audio kept, and the page counts as read (its exact bytes stay in the source). A
page where **no** encrypted chunk authenticates is a missing key, never damage, and is never released.

**Sending the delete.** `Worker.release_proof` re-reads device info and status, and refuses if the storage
generation, the device binding, the oldest page, or the session (backwards) changed, or the newest went
backwards. New later pages are fine; they are excluded. It then reruns `ReleaseLedger.verified` with a fresh
keyring. `Worker.release_synced` requires the exact previewed oldest/through/session, requires an acknowledged
GATT write, **clears the ledger before writing** (a failed write may still have executed), sends command 7 with
`write_gatt_char(..., response=True)`, records the released page (`note_released`), then reads status again.
`confirmed` is true only if the new oldest is past the released page or storage is empty.

**After the delete.** `Worker.effective_status` moves the reported oldest to one past this PC's own released page,
so copies stop waiting for pages that are gone. `Worker.continue_release` resends the delete for the **same
recorded page** while the pendant's oldest has not passed it. Page numbers only grow, so nothing new is touched.
`automaticCheck` in `electron/main.cjs` calls `continue_release` before each automatic copy, and skips the copy
while a resend went out.

**Waiting for a quiet moment.** `autoFreePendant` (`electron/main.cjs`) runs after a stored copy that was either
complete or produced `releasablePages > 0`, only for the preferred connected pendant and only if the setting is on.
It asks the worker for `mic_status`. If the mic is faulted, it does not free (the restart comes first). If the
pendant was last active less than `FREE_QUIET_MS` (2 minutes) before its newest copied page, it defers, for at
most `FREE_DEFER_MS` (15 minutes). Then it calls `preview_release` and `release_synced` with the previewed
boundary; the worker re-proves everything on both calls.

---

## 4. Pendant-side encryption (opt-in)

### Problem

The pendant can encrypt audio to a server key. Without Limitless's servers, a user who wants that protection needs
a key held only on their PC, and needs to know whether the pendant actually uses it.

### What we learned about the hardware

Scheme, credited in the module docstring to an open-source client and checked against firmware 1.1.x
(`worker/pendant_crypto.py`):

- The PC sends a 65-byte uncompressed P-256 public key with field 28 (`SetServerPublicKey`).
- The pendant reports its own key in device-info field 15.
- AES-128 key = HKDF-SHA256(ECDH(server private, device public)). Each chunk then carries audio field 13
  (`EncryptedBytes`: nonce, ciphertext, tag, packet offsets), AES-GCM without associated data.
- The firmware keeps "encryption on" in RAM only: after any restart it records plaintext until the key is pushed
  again.
- Firmware 1.1.x stores the key **without replying**; its own log says the key was stored
  (`Worker.push_server_key`; `EVIDENCE_LOG_MARKERS` in `pendant_crypto.py`).

### Solution

**Key and recovery key.** `KeyStore.prepare` generates a P-256 private key and shows it as a recovery key:
version byte + key + a 7-byte SHA-256 checksum, base32, 16 groups of 4 (`encode_recovery`). `KeyStore.confirm`
installs it only after the user types the last group back. `decode_recovery` tolerates common misreadings
(0/1/8) and rejects bad checksums. Private keys live only in `.pendant-keys.enc` (AES-GCM under the vault key)
and in memory. Older keys are kept so earlier pages stay readable (`MAX_KEYS`).

**Pushing.** `Worker.arm_encryption` runs before every copy while encryption is on: it reads device info, binds
the device key (`KeyStore.bind`), and **refuses to push if the device key changed** (factory reset or another
pendant) until the user confirms a new recovery key. It records the newest page index just before the push, then
`push_server_key` writes field 28 with an acknowledged write. The result is `sent`, `armed` (a reply within a
short wait) or `unconfirmed` (no acknowledged write available).

**Why confirmation is evidence-based.** Since the firmware sends no reply, a successful write proves delivery,
not that the pendant encrypts. `page_evidence` (`worker/pendant_crypto.py`) judges each copied page against the
push in force when the page started (ordered by page index, and by clock with drift margins):

| Result | Evidence |
|---|---|
| `verified` | audio that decrypts with the current key, or the firmware's "key stored" log line near the push |
| `not_encrypting` | plain audio in the same boot as the push |
| `restart_gap` | plain audio from a boot that began after the push (the pendant restarted and forgot the key) |

Plain audio is judged only when the clock was set on the pushing connection and the boot can be told apart.
`electron/encryption.cjs` (`safeEncryptionStatus`) passes only sanitized status fields to the UI.

---

## 5. The firmware mic fault

### Problem

The pendant firmware can lose its microphone while still reporting RECORDING. From 2026-11-27 to 2026-11-30 this
lost 2.5 days of audio, including a meeting.

### What we learned about the hardware

The pendant writes its firmware log into status pages. Before the fault it logged a burst of mic-path errors
(frame allocation `-12`, PDM read `-61`) and afterwards saved no audio. Only a restart brought the mic back
(`worker/telemetry.py`, comment above `MIC_FAULT`).

### Solution

**Detection from the pendant's log.** Copied pages feed `TelemetryStore` (`worker/telemetry.py`, encrypted
`.telemetry.enc`), which keeps cleaned log lines (addresses and long hex redacted, `clean_log_line`) and
recording, storage and reset events. `_mic_fault` finds the newest log line matching `MIC_FAULT`
(`<err>` from `omni_mic`, `pdm_mic` or `audio`). The fault counts as cleared if a storage or recording event
appears more than one page later, or a reset record shows a different boot time. `mic_status` returns the fault
state plus `activity` (`quietMs`, used by section 3's quiet-moment rule).

**Automatic restart.** `refreshMicStatus` (`electron/main.cjs`) runs after copies and backfills.
`autoRestartPendant` restarts the pendant once per fault page, at most every `AUTO_RESTART_GAP_MS` (15 minutes),
never during a copy or another operation (it retries in 30 seconds), and only if the setting is on.
`sendRestart` calls `restart_device` (field 11, section 1) and schedules a check that reconnects and copies. The
user is told the pendant was restarted and that its recordings are kept.

A copy with no audio should be diagnosed from the pendant log first.

---

## 6. Conversations, transcription and local AI

**Parts into conversations.** Five-minute parts stay the unit of custody; conversations are derived and never
stored (`electron/conversations.cjs`). `buildConversations` places each part on the wall clock using its timeline,
drops time already shown by a better copy of the same audio (`dropRepeats`, ranked by `compareKeep`, ignoring
slivers under `SLIVER_MS`), and starts a new conversation when the silence between spans exceeds the gap setting
(`DEFAULT_GAP_MINUTES = 3`, choices 1–30). Untimed audio stays on its own. A provisional title comes from the first
sentence (`deriveTitle`). Clips that are transcribed but contain only sound tags or common hallucinated stock
phrases are marked `noSpeech` (`noSpeech`).

**Transcription tiers.** `worker/model_tiers.py` picks a tier per PC: **basic** = bundled Whisper Tiny;
**good** = faster-whisper large-v3-turbo on CPU at INT8 (needs enough RAM); **best** = turbo on an NVIDIA GPU at
FP16 when the CUDA runtime DLLs are present. Turbo and the CUDA runtime are downloaded only when the user asks,
from pinned revisions, each file checked against a SHA-256 (`TURBO`, `install_turbo`, `install_cuda`). Audio never leaves the PC.

**Local AI.** `electron/llm_engine.cjs` bundles llama.cpp's `llama-server` (Vulkan build, CPU fallback), serving a
chat model and an embedding model from GGUF files downloaded once with consent and hash-checked. It listens on
127.0.0.1 and requires an API key. `electron/ai.cjs` refuses any non-local endpoint (`localEndpoint`) and produces
title, summary, sections and action items per conversation (`analyze`, JSON schema output). `electron/ask.cjs`
answers questions by retrieval: keyword (BM25) and embedding hits merged by reciprocal rank fusion, excerpts
numbered `[1]..[n]`, the model told to answer only from them and cite numbers, and `citations` mapping each cited
number back to the conversation and exact moment.

---

## 7. Storage on the PC

### Everything encrypted at rest

- **Key.** On first start Electron generates a random 32-byte key and stores it wrapped with Electron
  `safeStorage` (Windows DPAPI) in `key.dpapi` under the app's `private` folder. If OS key protection is
  unavailable, the app refuses to run rather than store a plaintext key (`electron/main.cjs`, `app.whenReady`).
- **Format.** `b'PLOC1' || nonce[12] || AES-256-GCM(ciphertext || tag)`, with a different associated-data label
  per kind (`electron/core.cjs` `encrypt`/`decrypt`, `AUDIO_AAD`, `VAULT_AAD`; `worker/storage.py`
  `encrypt_audio`/`decrypt_audio`, `MAGIC`, `AAD`). Python and Node read each other's audio.
- **What is encrypted.** The library (`library.enc`, `Vault` in `electron/core.cjs`), every WAV (`.enc`), every copy
  journal and source (`Journal` in `worker/storage.py`, chained AES-GCM records), the dedup index, the release
  ledger, the parts catalog, telemetry and pendant keys (`atomic_encrypted` in `worker/sync.py`).
- **Durability.** Writes go to a temp file, fsync, then atomic rename (`atomicWrite` in `electron/core.cjs`;
  `atomic_encrypted` in `worker/sync.py`; journal appends fsync before parsing).
- **Decryption failure never overwrites.** `decrypt` throws "could not be authenticated. No data was overwritten".

### Exports are the only plaintext copies

Settings → Export and import writes a plain folder (`electron/backup.cjs`; contract in `docs/EXPORT_FORMAT.md`):
`manifest.json` with each file's size and SHA-256, `library.json`, imported history, and unencrypted WAVs if the
user includes audio. Keys, the pendant protection key, the recovery key and the MCP token are never written.
Copy evidence (`.source`, `.journal`) and search indexes are not exported. Import only adds, checks every file
first, refuses newer formats, and every app version imports every older format (`MIGRATIONS`). Single-conversation
text exports (TXT, JSON, SRT) come from `exportText` in `electron/core.cjs`.

---

## Where to start reading

| Concern | File | Symbols |
|---|---|---|
| Wire format and commands | `worker/protocol.py` | `parse_packet`, `Reassembler`, `*_command` |
| Connect, copy, release, restart | `worker/main.py` | `Worker.connect`, `start_sync`, `process_stored_message`, `finish_stored`, `prove_release_prefix`, `release_proof`, `release_synced`, `continue_release`, `restart_device` |
| Page parsing, dedup index, ledger | `worker/sync.py` | `storage_buffers`, `page_audio_and_encrypted`, `EncryptedIndex.authenticated`, `ReleaseLedger`, `Snapshot` |
| Opt-in encryption | `worker/pendant_crypto.py` | `KeyStore`, `page_evidence`, `encode_recovery` |
| Mic fault | `worker/telemetry.py` | `mic_status`, `_mic_fault`, `MIC_FAULT` |
| Duplicate cleanup | `worker/duplicates.py`, `worker/evidence.py` | `find_duplicates`, `prune_redundant_evidence` |
| Auto free and auto restart | `electron/main.cjs` | `autoFreePendant`, `autoRestartPendant`, `automaticCheck` |
| Conversations | `electron/conversations.cjs` | `buildConversations`, `dropRepeats` |
| At-rest encryption | `electron/core.cjs`, `worker/storage.py` | `Vault`, `encrypt`, `AudioStore` |
