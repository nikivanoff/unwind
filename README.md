# UnWind

**Your Limitless pendant, on your own PC. Free, private, local, yours.**

Limitless shut down its service on 2026-12-01. The pendant still records, but the app and the cloud that made it
useful are gone. UnWind brings it back, on Windows, without the cloud: it copies the recordings off the pendant
over Bluetooth, transcribes them on your computer, and lets you browse, search and ask questions about your own
day.

It is free and open source. No account, no subscription, no cloud: your recordings never leave your PC. (The only
network use is downloading AI models and the AI engine when you choose to, calendar sync if you connect a
calendar, and a daily check of GitHub for a newer release, which you can turn off.) It
was made by a Limitless owner who didn't want to lose the habit (or the pendant), and it's shared for everyone
else in the same boat. **It is given away as is, with no support:** please read
[free, as is, no support](#please-read-first-free-as-is-no-support) before you rely on it. The name
is a fond, slightly snarky nod to where it all started (Rewind). How it was built:
**[the story behind UnWind](docs/STORY.md)**.

> UnWind is an independent project. It is not affiliated with, endorsed by or supported by Limitless or Omi.
> "Limitless" names the compatible hardware only.

Website: **[unwind.nikivanoff.com](https://unwind.nikivanoff.com/)** · Privacy policy:
**[unwind.nikivanoff.com/privacy](https://unwind.nikivanoff.com/privacy)**

<!-- Screenshots: docs/media/, from a fictional demo library (scripts/demo/screenshots.cjs). -->
![Captures: a day of conversations with AI titles, summaries, action items and transcripts](docs/media/captures.png)

| | |
|---|---|
| ![Ask: questions answered from your own transcripts, with cited moments](docs/media/ask.png) | ![The floating chat, asking about one conversation](docs/media/chat.png) |
| ![Search across every capture](docs/media/search.png) | ![Calendar week view with meetings and recordings](docs/media/calendar-week.png) |
| ![Reminders the local AI found in your conversations](docs/media/reminders.png) | ![Meetings, with auto-record for this PC](docs/media/meetings.png) |
| ![A long transcript, expanded](docs/media/captures-expanded.png) | ![Dark mode](docs/media/captures-dark.png) |

<sub>Every name and conversation in these screenshots is made up, including the speaker names, which come with the
demo data (see Limitations).</sub>

## What it does

- **Copies your pendant's recordings** to your PC over Bluetooth, automatically while the app is open. Space on
  the pendant is freed only after every page is proven byte for byte on your disk, so nothing is lost.
- **Transcribes on your PC** with Whisper, with timestamps. A bigger, more accurate model is one click away (and
  uses an NVIDIA graphics card if you have one); older recordings can be re-transcribed with it.
- **Captures:** your day as conversations, with titles, summaries, sections and action items written by an AI
  model that runs on your PC. Categories, edits, playback and downloads.
- **Ask:** chat with your own history ("what did I promise to do this week?"). Answers cite the exact moments;
  click one to jump there. The floating chat can ask about a single conversation. Chats export to Markdown or text.
- **Search** every transcript instantly, by words or by meaning.
- **Reminders:** tasks the local AI finds in your conversations, with due dates, to accept or dismiss.
- **Calendar and meetings:** month, week and list views; add meetings, and auto-record a meeting with your PC's
  audio and microphone. Google Calendar and Outlook sync is new and still early (see below).
- **Pendant health:** battery history, restarts and the pendant's own log. It also catches a known firmware
  fault where the microphone dies while the pendant still says it is recording, and restarts the pendant.
- **Imports your Limitless export,** so your old conversations, reminders and Ask chats sit next to new ones.
- **Encrypted at rest:** recordings, transcripts and chats are encrypted on disk, with the key held by Windows.
  Optional encryption on the pendant itself, with a recovery key.
- **Export everything** to an open folder format, and import it back ([format](docs/EXPORT_FORMAT.md)).
- **For tinkerers:** an opt-in, read-only local MCP server so Claude or another AI app on your PC can read your
  transcripts.

The full tour is in the **[user guide](docs/USER_GUIDE.md)** (also built into the app under **Help**).

## Please read first: free, as is, no support

UnWind is a free tool shared by one Limitless owner with others in the same boat. **It comes with no warranty,
no promises and no support.** Nobody is on call: questions, issues and requests may go unanswered, and there is
no schedule for fixes or new versions. It is given away under the MIT license "as is"; you use it at your own
risk. If that doesn't work for you, please don't rely on it for anything you can't afford to lose.

## What you need

- **Windows 11, 64-bit.** Windows 10 may work but has never been tried. There is no Mac, Linux or phone version.
- **Bluetooth** built into the PC or a USB adapter.
- **16 GB of memory** at least. A graphics card (NVIDIA works best) makes transcription and the AI much faster;
  without one, UnWind picks smaller, slower models and tells you which ones it uses.
- **Disk space:** up to about 10 GB for the app and its AI models (less without a graphics card), plus room for
  your recordings.
- **An internet connection once** for the AI features: the AI model (several GB) downloads when you click
  Download in Settings. A small speech model ships with the app, so copying and transcribing work offline.
- **A Limitless pendant** that you own. It is the only device UnWind has been used with.
- The app needs to be **open (it can sit in the tray) with the pendant in Bluetooth range** to sync. The pendant
  keeps recording on its own in between and holds its recordings until the next copy.

## Install

1. Download `UnWind-<version>-x64-Setup.exe` from this repository's **Releases** page.
2. Run it. It installs for your Windows user only (no administrator prompt), adds **UnWind** to the Start menu,
   and asks whether you also want a desktop shortcut. It is code-signed (publisher: Nik Ivanoff). While the
   signature is new, Windows SmartScreen may still show a blue "Windows protected your PC" box: choose
   **More info → Run anyway**.
3. Open **Device**, choose **Scan**, then **Connect** on your pendant. From then on it syncs by itself whenever
   the app is open. [Getting started](docs/GETTING_STARTED.md) has the details.

Closing the window keeps UnWind running in the tray so it can keep syncing; quit from the tray icon. To start it
again, open the Start menu and type **UnWind**.

**Uninstall** from Windows Settings → Apps → Installed apps → UnWind. Your recordings and settings
(`%LOCALAPPDATA%\UnWind`) are kept, so installing again picks up where you left off; delete that folder yourself
only if you want everything gone.

Prefer not to install? `UnWind-<version>-x64-Portable.exe` is the same app as a single file: it adds no Start
menu entry, so keep the file somewhere you can find it and run it from there.

## Limitations (what to expect)

- **Tested on very little hardware.** It was built and used daily on one Windows 11 laptop with an NVIDIA
  graphics card and one pendant. Other PCs, Bluetooth adapters and pendant firmware versions are untested, and
  Bluetooth on Windows can be temperamental.
- **Your backups are your job.** There is no cloud and no copy anywhere else. The library is encrypted with a key
  held by your Windows user account: if you lose that account or reinstall Windows, the library can't be read.
  Use **Settings → Export** regularly, and keep your Limitless data export somewhere safe.
- **If you turn on pendant encryption,** save the recovery key. Without it, those recordings can only be read on
  the PC that holds the key.
- **No speaker separation for new recordings.** Pendant transcripts are not split by who is speaking; you can name
  speakers by hand. Imported Limitless history keeps its speaker names, and meeting recordings tell you apart
  from the PC's audio.
- **AI output can be wrong.** Titles, summaries, reminders and Ask answers come from a small model on your PC;
  they can miss or invent things. Check the cited moments before you rely on an answer.
- **Transcription accuracy** depends on the model, the audio and the language (the language is detected
  automatically; English is the only one that has been used much).
- **Calendar sync** with Google and Microsoft is new and lightly tested. Google keeps new apps in a testing phase
  until it has reviewed them, so Google Calendar may not connect for you. Meetings you add in UnWind always work.
- **The Limitless export has no audio,** so imported history is text only.
- **No automatic updates.** New versions, if any, appear on the Releases page; download them yourself.
- **SmartScreen** may warn about the download until the new code-signing certificate builds reputation.
- UnWind can't update the pendant's firmware, and does not talk to any Limitless or Omi service.
- Upgrading from **Pendant Local** (the old name): quit it from its tray icon, then start UnWind. Your library
  moves over by itself; nothing is copied or deleted.

## How it works

Copying from the pendant, proving a copy before anything is freed, on-pendant encryption and the firmware's
quirks took most of the effort. They are written up in **[How it works](docs/HOW_IT_WORKS.md)**. The wire
protocol notes are in [docs/PROTOCOL.md](docs/PROTOCOL.md) (written at v0.1.5; the code wins where they differ)
and a map of the code is in [CONTRIBUTING.md](CONTRIBUTING.md#where-things-are).

```
Pendant ──BLE──▶ Python worker (bleak, protobuf) ──▶ encrypted pages + audio parts
                     │                                   │
                     ├─ release proof ──▶ frees pendant  ├─ faster-whisper ──▶ transcripts
                     │                                   │
Electron main (IPC, vault, DPAPI key) ◀──────────────────┴─ llama.cpp ──▶ titles, summaries, Ask
        │
React UI: Captures · Calendar · Meetings · Ask · Reminders · Pendant health · Settings
```

## What's next

A phone app that records with or without the pendant and syncs to your PC, and a public website.

## Contributing

The code is here so you can read it, build it and fork it. Issues and pull requests may be read when there is
time, but there is no promise of a reply, a fix or a merge (see "free, as is, no support" above).
**[CONTRIBUTING.md](CONTRIBUTING.md)** has the setup, the test gates and the build.

## License

MIT, see [LICENSE](LICENSE). Parts of the pendant protocol code and fixtures are adapted from Omi and keep
**Copyright (c) 2024 Based Hardware Contributors** with its notice in `worker/LICENSE.OMI`. The pendant's encryption scheme and several
message schemas follow the public reverse-engineering in MAkcanca/pendant-cli. Bundled third-party
components keep their own licenses ([THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md), `docs/licenses/`).
