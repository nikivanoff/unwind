# UnWind export format

Settings → **Export and import** writes everything in the app to a plain folder
and reads such a folder back. This document is the contract for that folder.
Code: `electron/backup.cjs` (`FORMAT`, `FORMAT_VERSION`, `exportAll`,
`importAll`, `MIGRATIONS`). Tests: `tests/test_backup.cjs`.

## Rules that never change

1. **Every version of the app imports every older format version.** When the
   format changes, raise `FORMAT_VERSION` and add `MIGRATIONS[n]` that turns
   format *n* data into format *n + 1*. Never remove a migration.
2. **A newer export is refused, not guessed at.** An app that sees a
   `formatVersion` above its own asks the person to update.
3. **Import only adds.** It never deletes, overwrites or reorders what is
   already in the app. Importing the same export twice changes nothing the
   second time.
4. **Every file is checked before anything changes.** Each file listed in the
   manifest must exist with its listed size and SHA-256, or the whole import is
   refused.
5. **No secrets.** Encryption keys, the pendant protection key, the recovery
   key and the MCP access token are never written. Pendant copy evidence
   (`.source` and `.journal` files) and search indexes are not exported; the
   indexes are rebuilt after an import.

## Folder layout (format version 1)

The folder is named `UnWind export YYYY-MM-DD HHMM` (`Pendant Local export …` before 0.3.0; the name is not checked on import) (with ` (2)` and so
on if that name exists).

| Path | Contents |
| --- | --- |
| `manifest.json` | The manifest (below). Written last. |
| `README.md` | A short explanation for whoever finds the folder. |
| `library.json` | The app library (below). |
| `history/<name>.json` | Imported Limitless history: `YYYY-MM` month files, `reminders`, `chats`, `edits`. |
| `audio/<sessionId>.wav` | One recording's audio, unencrypted WAV, named by its session id. Present only when the export includes audio. |

### manifest.json

```json
{
  "format": "pendant-local-export",
  "formatVersion": 1,
  "appVersion": "0.2.38",
  "exportedAt": "2026-11-30T23:10:00.000Z",
  "includesAudio": true,
  "counts": { "recordings": 220, "audioFiles": 214, "historyFiles": 25 },
  "files": [ { "path": "library.json", "bytes": 123456, "sha256": "…" } ]
}
```

`files` lists every file except `manifest.json` itself, with forward-slash
paths relative to the folder. No path may contain `..` or be absolute.

### library.json

The library object as the app keeps it, minus private fields:

| Field | Meaning | Import |
| --- | --- | --- |
| `sessions[]` | Recordings: `id`, `title`, `createdAt`, `source` (`pendant`, `pc`, `import`), `captureMode`, `duration`, `segments[]` (transcript lines `{start, end, text, speaker?}`), parts (`groupId`, `partIndex`), recorded times (`recordedStart`, `recordedEnd`, `timeline`), status and warnings. | Added when the id is new and not deleted here; audio comes from `audio/<id>.wav`. |
| `tombstones[]` | Ids of recordings deleted on purpose. | Respected: those ids are never imported. |
| `conversationEdits{}` | Edits to Captures conversations, by capture id. | Missing ids added. |
| `categories[]` | The category list. | Missing names added (case-insensitive). |
| `captureCategories{}` | Categories on each capture, by capture id. | Missing ids added. |
| `askChats[]` | Ask chats `{id, title, messages[], focus?}`. | Missing ids added. |
| `ai{}`, `aiReminders`, `reminderStatus` | Local AI titles and summaries, AI reminders, reminder states. | Missing keys or ids added. |
| `settings{}` | App settings, minus anything named like a token, secret, password or key. | Not imported (each PC keeps its own). |

A capture id is `c_<first part session id>_<offset in ms>`; imported Limitless
conversations use their `lx_…` ids.

### history/

The decrypted Limitless history files, one JSON per file:
`YYYY-MM.json` is `{version: 1, conversations: [{id, day, start, end, title, sections[]…}]}`,
`reminders.json` is `{reminders: [{id…}]}`, `chats.json` is `{chats: [{id…}]}`,
`edits.json` is `{version: 1, conversations: {<id>: edit}}`. Import merges by id
and keeps everything already present.

## Changing the format

1. Make the change in `exportAll`, raise `FORMAT_VERSION`.
2. Add `MIGRATIONS[old] = data => …` that upgrades the old `library.json` data.
3. Add a test that imports a folder written in the old format.
4. Update this document: a new section for the new version; keep the old one.
