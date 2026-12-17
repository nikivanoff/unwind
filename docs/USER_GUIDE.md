# UnWind user guide

UnWind keeps your pendant recordings, PC recordings and imported audio on this computer, transcribes them here, and lets you search them, ask questions about them and export them. Nothing is sent to the cloud. Your library is encrypted with a key tied to your Windows user account.

The left menu has: **Captures**, **Calendar**, **Meetings**, **Ask**, **Reminders**, **Device**, **Pendant health**, **Settings** and **Help** (this guide). The round chat button at the bottom right opens **Ask** on any screen.

## Getting started

1. **Connect your pendant.** Open **Device**, turn on Windows Bluetooth, choose **Scan**, then **Connect** on your pendant. The app remembers it and reconnects by itself whenever the app is open and the pendant is nearby.
2. **Let it sync.** While the app is open, it checks the pendant every 15 minutes (and whenever you press **Sync now**), copies new recordings, checks every page byte for byte, and then frees that space on the pendant.
3. **Read and listen.** New recordings appear in **Captures**, grouped into conversations by the time they were recorded, and are transcribed automatically.
4. **Ask.** Use **Ask** (or the chat button) to ask questions about what you heard and said. Answers cite the exact moments.

Keep the app running (it can sit in the background) so it can sync. Turning the pendant off or keeping it out of Bluetooth range just delays syncing; recordings wait safely on the pendant.

## Captures

Captures is your timeline. Each card is one conversation: speech close together in time is joined into one capture, and a pause with nobody speaking starts a new one, even when the pendant kept recording room sound in between.

- **Change day:** use the arrows, or the calendar button next to them. Days with recordings have a dot. **Today** opens today, even before anything is recorded; **Latest day** opens the newest day with recordings.
- **Several days at once:** set **From** and **To** next to the search box to list every capture on those days, newest first. The × clears them. Captures, Calendar, Meetings and Reminders all have **Today** and **From / To**, and their top bar stays on screen while you scroll.
- **Search:** type in the search box at the top (or press **Ctrl+K** anywhere). Results come from every capture, your Limitless history, reminders and Ask chats. Click a result to open that moment. Use quotes for an exact phrase. Clear the box to return to the day view.
- **Play:** **Play conversation** plays every part of the capture in order. Click the play mark next to any line to start from there. The player at the bottom has a seek bar across the whole capture and a speed control (0.75× to 2×).
- **Ask:** asks the local AI about this one capture (see Ask).
- **Download:** saves the capture's audio (all parts joined into one WAV file), the transcript for AI tools (Markdown, good for pasting into ChatGPT, Claude or similar), the transcript as plain text, or copies the transcript to the clipboard. Downloads are not encrypted; save them somewhere private.
- **Edit:** fix the title, summary, section names, speaker names and any line. Your edits are kept when recordings are transcribed again or regrouped. **Undo edit** reverses the last save.
- **Details:** opens the recording files behind the capture (see All recordings).
- **Categories:** **+ Category** on a capture lets you tick categories or type a new one. The category menu at the top shows only captures in one category. Manage the list in Settings → Categories.
- **Record this PC:** records your computer's audio and microphone together (for online meetings), labelled You and Others, then transcribes it.
- **Import audio:** adds an audio file (WAV, MP3, M4A, OGG or FLAC, up to 50 MB) and transcribes it.
- **Sync status:** the top right shows whether the pendant is connected, copying or up to date, and when the last copy came in. **Sync now** copies right away.

Short clips with no speech are folded into a "short clips" row so they do not clutter the day.

### All recordings

**All recordings** (from Captures, or **Details** on a capture) lists every recording file one by one. A long pendant copy is saved as roughly 5-minute parts. Here you can play a single part, transcribe it again, read its warnings, export it (TXT, JSON, SRT or the original audio) and delete it. **Find duplicates** checks for repeated copies of the same pendant audio and offers to remove them; the copy with your edits or the only transcript is always kept. **Back to Captures** returns to the timeline.

## Calendar

Calendar shows your meetings and your recordings side by side.

- **Month, Week or List:** Month is the familiar grid. Week gives each of the seven days a tall column, so titles have room. List shows the month day by day, one full-width row per item with its whole title. The arrows step a month (a week in Week view); **Today** jumps back. UnWind remembers the view you picked.

- **Show:** Both, Calendar (meetings only) or Recordings (captures only). Blue items are meetings, green items are your recordings (title, start time and length), tan items are conversations from your Limitless history. A small microphone marks a meeting set to auto-record.
- **Click any item** for a quick view. A recording's quick view has **Open in Captures** and **Ask about it**. A meeting's quick view shows its time, place, link (**Join the meeting** opens it in your browser), attendees and notes, the recording made during it if there is one, an **Auto-record** checkbox, and **Edit**, **Delete** and **Open in Meetings**.
- **New meeting** (or double-click a day) adds a meeting: to UnWind only, or to a connected Google or Outlook calendar.
- **Guests:** on a Google or Outlook meeting you organize, type email addresses in **Guests**. When you save, Google or Outlook emails each new guest an invitation, and guests are told about later changes and about a cancellation. Each guest's reply (Going, Maybe, Not going) shows when you open the meeting. A meeting someone else organizes shows its guests, but only the organizer can change them. UnWind-only meetings cannot send invitations.
- **+N more** on a busy day lists everything on it. The arrows change month; **Today** jumps back.

## Meetings

Meetings lists your upcoming meetings (next 30 days) by day, with **Show the last 14 days** for past ones. Each meeting shows its time, length, calendar, place, a **Join** link and, once recorded, a link to its recording in Captures.

- **Auto-record** on a meeting starts **Record this PC** (the PC's audio and, if chosen, your microphone) 1 minute before the meeting and stops it 2 minutes after it ends. The recording is named after the meeting and transcribed like any other. Your pendant keeps recording as usual.
- **Auto-record all meetings** queues every future meeting. Untick any meeting to skip it.
- **Include my microphone in auto-recordings** decides whether your own voice is captured from the PC microphone.
- UnWind must be running (it can be minimized) for auto-record to start. Tell people on your calls that they are being recorded; many places require everyone's consent.

## Ask

Ask answers questions about your own conversations using the AI on this computer. It reads the most relevant transcript lines and cites them with numbers; click a number to open that moment in Captures.

- **Ask from a capture:** the **Ask** button on a capture opens the chat about that capture only, for example "Summarize this", "What did we decide?", "What are my action items?"
- **Ask about everything:** the chat button at the bottom right (or the Ask page) searches all your captures. Phrases like "today", "yesterday", "last Tuesday", "this week" or a date narrow it to those days. "Last time I talked about…" looks at the most recent conversations.
- **Ask for help with the app:** questions like "How do I export everything?" are answered from this guide.
- **New chat** starts over; the full Ask page keeps your chat history (encrypted on this PC) and your imported Limitless Ask history.
- **Think it through** (Ask page) lets a reasoning model think before answering: slower, sometimes better on hard questions.

Ask needs the local AI. The app includes its own engine (Settings → Local AI); on a PC with a graphics card it runs a 9B model, on other PCs a smaller one. The first answer after starting can take a little longer while the model loads.

## Reminders

Reminders lists action items the local AI found in your conversations (Suggested), and reminders imported from Limitless. Accept, mark Done or Dismiss each one; Undo puts it back. A reminder you handled is not suggested again when the conversation is transcribed again.

## Device

- **Connect / Disconnect** your pendant. After a manual Disconnect, the app does not reconnect until you connect again.
- **Sync now** copies stored recordings right away.
- **Storage** shows how full the pendant is. Copied recordings are freed automatically (see Settings).
- **LED brightness** sets the pendant light.
- **Experimental live PC stream** streams the pendant microphone to this PC in real time (it may be silent on pendant firmware 1.1.20).

## Pendant health

Battery, charging, restarts, recording activity and the pendant's own log (with Bluetooth addresses removed), read from the status pages the pendant stores between recordings. Useful when something seems wrong.

**Is my pendant working?** The line at the bottom of the left menu answers it on every page: whether the pendant is recording or waiting for speech, its battery, and how long ago UnWind last heard from it. It repeats what the pendant itself reported at the last copy, so it says plainly when there has been no word for a long time. The pendant's light can be off while it works; go by this line, not the light.

## Settings

- **Calendars:** connect Google Calendar or Microsoft 365 / Outlook. You sign in in your browser (until Google finishes reviewing UnWind, Google may say it hasn't verified the app: choose **Advanced**, then **Go to UnWind**); meetings from 60 days back to 90 days ahead sync every 10 minutes, and meetings you add, change or delete in UnWind are saved to that calendar too. **Disconnect** removes the account and its meetings from UnWind without changing your calendar. (If the Connect buttons are greyed out, calendar sign-in is not set up in this version yet; meetings you add yourself still work.)
- **Appearance:** text size, text weight, line spacing, letter spacing, and theme (Light, Dark or Match Windows).
- **Categories:** add, rename or remove categories. Renaming updates every capture; removing takes it off every capture.
- **Export and import:** export everything to a folder, or import an export (see below).
- **Automatic stored audio sync:** turn automatic copying on or off; choose how often to sync (every 15 minutes by default; from every 2 minutes up to once a day, or a custom interval). **Free copied recordings on the pendant** removes pages from the pendant only after every page is proven byte for byte on this PC, and only in a quiet moment (when the pendant has heard no conversation for 2 minutes, at most 15 minutes later). **Restart the pendant if its microphone stops** (on by default) restarts the pendant when its own log shows the microphone has stopped; a restart keeps every recording, the pairing and the protection key.
- **Automatic local transcription:** transcribes new recordings as they arrive.
- **Local transcription:** choose the speech model tier. "Best" downloads a larger, more accurate model (and, on a PC with an NVIDIA graphics card, the runtime to use it) after you agree; you can re-transcribe older recordings with it.
- **Local AI:** the built-in AI engine (or LM Studio/Ollama on this PC) used for titles, summaries, reminders and Ask.
- **Conversations:** how long a pause with nobody speaking starts a new capture (3 minutes by default).
- **Protect recordings on the pendant:** encrypts new recordings on the pendant with a key only this PC holds. **Save the recovery key** somewhere safe; it is the only way to read those recordings on another PC.
- **Limitless history:** imports your Limitless data export (.zip): conversations, reminders and Ask chats appear in Captures on the days they happened. The export has no audio.
- **App preferences:** **Close to system tray** (on by default) keeps UnWind copying and recording after you close its window. The tray icon's menu has **Open UnWind**, **Sync now** and **Quit UnWind**. **Check for updates** (on by default) asks GitHub once a day for the newest release number and shows a notice when a newer UnWind is out; **See what's new** opens its GitHub release page, where you download it yourself. **Check now** checks at any time.
- **MCP server (advanced):** lets other AI apps on this PC read your captures through a local, password-protected connection. Off by default.

## Export and import

Settings → Export and import:

- **Export everything** writes a folder named "UnWind export (date)" with your recordings, transcripts, edits, categories, reminders, Ask chats, Limitless history and all audio as WAV files. **Export without audio** leaves the audio out (much smaller).
- **Import an export** reads such a folder, on this PC or a new one. It only adds what is missing and never deletes or overwrites anything. Every file is checked first; a damaged export is refused before anything changes.
- The export folder is **not encrypted**. Keep it private. Encryption keys, your pendant protection key and your recovery key are never included.
- Exports from older versions of the app can always be imported by newer versions.

## Troubleshooting

**The pendant recorded nothing / a meeting is missing.** The pendant's firmware can lose its microphone and keep looking like it records. UnWind watches the pendant's log for this, shows a warning and restarts the pendant automatically (Settings → Restart the pendant if its microphone stops). You can also use **Restart pendant** on the warning. Audio the pendant never recorded cannot be recovered.

**"Last sync did not finish; retrying".** A copy stopped early, often because the pendant moved out of Bluetooth range. Keep it near the PC; the app retries (2, 4, 8, 16, then 30 minutes apart). **Sync now** retries immediately. Nothing is freed on the pendant until it is safely on this PC.

**The pendant will not connect.** Check Windows Bluetooth is on and your phone's Limitless/Bluetooth connection is off. Keep the pendant close. Use **Device → Scan**, then **Connect**. Do not unpair or reset the pendant unless you mean to set it up again.

**"Please wait until …".** Another operation (a copy, a duplicate search, an import) is running. Wait for it to finish.

**Ask says to choose a model.** Open Settings → Local AI and turn on the built-in engine (or choose an LM Studio/Ollama model).

**A recording says "Incomplete stored copy".** Some pages were not received in that copy. They stay on the pendant and arrive with the next copy.

**Text is too small or too large.** Settings → Appearance → Text size.

## Privacy

- Everything stays on this PC. Recordings, transcripts, chats and settings are encrypted at rest with a key protected by your Windows account.
- Transcription and AI run locally. The update check reads only the newest release number from GitHub and sends nothing about you; turn it off in Settings → App preferences. Downloads of larger models happen only after you agree, from pinned sources, with checksums verified.
- Exports and downloads you choose to save are unencrypted copies; store them carefully.
- UnWind is independent software and is not affiliated with Limitless.
