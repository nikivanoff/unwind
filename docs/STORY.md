# The story behind UnWind

Limitless shut down its service on December 1, 2026. The pendants kept recording, but everything that turned
those recordings into something useful lived in the Limitless cloud. UnWind is what we built so that a pendant
someone already owns stays useful: it copies the recordings to a Windows PC, transcribes them there, and lets you
search and ask about your own day. No cloud, no account. The name is a fond, slightly snarky nod to where it all
started: Limitless was once called Rewind.

## Why it came about

The pendant itself was never the problem. It still records, still holds its audio, still talks Bluetooth. What
was ending was the service around it: the copying, the transcripts, the search, the Ask chat. For someone who had
worn one daily, that meant a working device about to become a box of audio nobody could reach.

So the goal was simple to say and hard to do: keep the pendant useful, on your own computer, with the same jobs
the cloud used to do. Copy the audio, transcribe it, stitch it into conversations, answer questions about it, and
bring the old Limitless history along so it all lives in one place. And because these are recordings of real
life, everything stays on the PC and stays encrypted.

The work started before this repository did. Versions 0.1.1 to 0.1.7 were built first, and the repository opens
on November 26, 2026 with a snapshot of 0.1.7. From there it was a race to the shutdown date, and then past it.

## The hard problems

### Talking to the pendant

The pendant speaks a private protocol over Bluetooth LE. There is no public spec, pairing is fragile, and some of
its commands destroy data or pairing. Everything UnWind knows about it came from reading open-source clients
(parts of the protocol code are adapted from the open-source Omi project, with its copyright notice kept) and from
watching real hardware.

That watching taught us things no document would have. A pendant that Windows already holds connected stops
advertising, so a scan can't find it after a drop; the app now reconnects to a paired pendant directly. Some
replies arrive with a field silently missing, which once made every copy look incomplete. And pairing broke once
and was hard to restore, which produced the first hard rule: UnWind never resets, unpairs or wipes the pendant.
The only command it may send of that kind is a plain reboot, which keeps pages, pairing and keys.

### Proving every page before freeing it

The pendant fills up, and freeing space on it is permanent. So UnWind follows a strict rule: nothing is freed on
the pendant until every page is proven byte for byte on the PC. We call it the release proof. Each copied page is
replayed from the raw Bluetooth data, its audio is decoded again, and the result has to match what was saved,
exactly.

Getting there took a long day. On November 27 alone, releases 0.2.9 through 0.2.21 each fixed one more way the
real pendant differed from the theory. Bluetooth drops a page or two out of roughly 15,000 on almost every full
read, so a perfect full copy is rare; UnWind learned to free the proven run of pages and leave the rest for the
next copy. The pendant erases in chunks and reboots, and keeps streaming already-freed pages for a while; UnWind
learned to wait it out. Later we found pages with damaged encrypted chunks that read identically every time and
blocked every release; the app now tells a damaged chunk apart from a missing key, keeps what it can, and never
frees a page it cannot prove.

There is only one real pendant to test with, and its pairing is fragile, so on December 2 we built a pendant
simulator. It plays the pendant's side of a copy and throws Bluetooth trouble at the app on purpose: lost
notifications, cut-off notifications, duplicated and swapped pages, a disconnect part-way through. Thousands of
randomized copies run against one rule: nothing is freed past a page that did not arrive whole. To check that the
simulator can actually fail, we planted bugs in the freeing code one at a time. Each one was refused by another
layer of the proof, so nothing unsafe happened. Only when two layers were broken together did the simulator catch
an unsafe release, on the first try.

### The microphone that died while saying it was recording

This one cost real recordings. From November 27 to November 30, the pendant's microphone failed while the
pendant kept reporting that it was recording. About two and a half days of audio were lost, a meeting among them.

The clue was in the pendant's own firmware log, which it writes into the pages UnWind copies: a burst of
microphone errors, then silence. Only a restart brought the mic back. Version 0.2.31 added a mic-fault alert and
a Restart button; 0.2.32 made the restart automatic, at most once every 15 minutes and never during a copy. Because
the fault had once followed a large erase during a conversation, freeing space now waits for a quiet moment. The
check and the automatic restart are now permanent rules of the project.

### Encryption at rest

Recordings of everyday life deserve better than plain files. Every recording, transcript, chat and index UnWind
keeps is encrypted with AES-256-GCM, and the key is held by Windows. If Windows can't protect the key, the app
refuses to run rather than store it in the clear. Exports and downloads are the only unencrypted copies, and each
one happens only when you confirm it. Version 0.2.6 added optional encryption on the pendant itself, with a
recovery key.

### Transcription and AI on an ordinary 16 GB PC

UnWind has to run on any Windows PC with 16 GB of memory, and get better on better hardware. Transcription uses
Whisper in tiers: a small bundled model that works anywhere, faster-whisper large-v3-turbo on the CPU, and the same
model on an NVIDIA graphics card when one is present. Bigger downloads happen only when you ask, from pinned
versions, each file checked against a known hash.

Titles, summaries, action items and the Ask chat come from llama.cpp running on the PC, bundled with the app
since 0.2.26. Ask finds the relevant moments with keyword and meaning search combined, tells the model to answer
only from them, and cites each source so you can click straight to the moment.

### Bringing the Limitless history home

New recordings were only half of it. Before the shutdown, the Limitless data export was the one way to keep the
history: the conversations and the Ask chats. Importing it landed on the first day of the repository, November 26,
in its own encrypted store, and search across the imported history followed on November 28. Old conversations and
new recordings now sit side by side.

### Calendar sync and meeting recording

Version 0.2.38 added a calendar, a Meetings page and auto-record for meetings, using the PC's microphone and
system audio (Record this PC arrived in 0.2.23). On December 2, Google and Microsoft calendar sign-in apps were
registered, two-way sync was made safe for live accounts, and several accounts can now sit side by side, with a
meeting you are invited to on more than one account shown and recorded once. A real two-way test with each
provider is next on the list.

### Code signing

An unsigned download meets Windows warning screens. We chose Azure Artifact Signing and signed as an individual,
so the publisher shown is Nik Ivanoff. The first route, electron-builder's built-in Azure option, failed for lack
of a .NET SDK, so the build now signs through a small hook around Microsoft's signtool. Version 0.3.1 was the first
code-signed build. SmartScreen reputation still has to build over time with clean downloads under the same
identity.

## Timeline

| Date | Milestone |
|---|---|
| 2026-11-26 | Repository starts from the Pendant Local v0.1.7 source |
| 2026-11-26 | 0.2.0: pendant parts stitched into timed conversations |
| 2026-11-26 | Limitless history import |
| 2026-11-26 | Local AI titles, summaries, sections and action items (0.2.3) |
| 2026-11-26 | Opt-in pendant encryption with a recovery key (0.2.6) |
| 2026-11-27 | Copied pages freed on the pendant automatically, behind the release proof |
| 2026-11-27 | 0.2.9 to 0.2.21: the release proof hardened against the real pendant |
| 2026-11-27 | Transcription tiers with GPU and CPU fallback (0.2.22); Record this PC (0.2.23) |
| 2026-11-28 | Search across new and imported history (0.2.24); Ask (0.2.25); bundled llama.cpp engine (0.2.26) |
| 2026-11-30 | Mic-fault alert and restart (0.2.31); automatic restart (0.2.32) |
| 2026-11-30 | Captures page and floating chat (0.2.37) |
| 2026-11-30 | Categories, dark mode, export and import, user guide, Calendar and Meetings with auto-record (0.2.38) |
| 2026-12-02 | Renamed from Pendant Local to UnWind; 0.3.0, the first UnWind build |
| 2026-12-02 | 0.3.1, the first code-signed build |
| 2026-12-02 | Google and Microsoft calendar sync with several accounts; 0.3.2 to 0.3.4 |
| 2026-12-02 | Calendar Week and List views (0.3.5); pendant simulator |

## By the numbers

- Built in **7** days, November 26 to December 2, 2026, after seven 0.1.x versions.
- **361** app tests passing at 0.3.5 <!-- source: npm test, 2026-12-02, "tests 361 pass 361" -->, plus the
  worker's Python suites.
- **2,000** randomized pendant-simulator copies with injected Bluetooth faults, zero pages freed unsafely
  <!-- source: UNWIND_SIM_RUNS=2000 UNWIND_SIM_SEED=1000 python -m unittest test_worker_pendant_sim, 2026-12-02: held 581, freed 923, clean 496, OK -->.
- Every release build is checked file by file against the source before it ships (`scripts/verify_portable.py`).
- About **41,000** lines of code.

## How it was built

Nik Ivanoff directed the project: what to build, in what order, and every decision that touched the pendant, the
data or a release.

A few rules held throughout, each because something went wrong once: never reset or unpair the pendant, never free
a page on the pendant before its copy is proven, keep the mic-fault check, and store recordings only encrypted.
Tests and the type check pass before every change.

## What's next

- **The website** at unwind.nikivanoff.com, with a privacy policy, so Google sign-in can leave its testing mode.
- **Calendar sync live:** a real two-way test with Google, then Microsoft.
- **A plain-language user guide** built from real screenshots.
- **Beta:** the signed portable build to a few users, then a per-user installer that can update itself.
- **Auto-record without the pendant,** using the PC's own microphone.
- **A phone app** that records with the pendant or without it, and syncs to your PC.

UnWind is an independent project. It is not affiliated with, endorsed by or supported by Limitless or Omi.
"Limitless" names the compatible hardware only.
