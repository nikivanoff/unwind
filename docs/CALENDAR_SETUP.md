# Calendar sync setup (Google Calendar and Microsoft 365)

UnWind syncs calendars two ways with OAuth 2.0 (authorization code + PKCE,
loopback redirect, RFC 8252: Google gets `http://127.0.0.1:<random port>/callback`,
Microsoft gets `http://localhost:<random port>` to match its registered `http://localhost`). The
code is in `electron/calendar_sync.cjs`; the client ids are read from
`calendar-oauth.json`:

1. `%LOCALAPPDATA%\Pendant Local\calendar-oauth.json` (per-PC override), then
2. the bundled `resources\calendar-oauth.json`, written at build time by `scripts/calendar-config.cjs`
   (electron-builder `beforePack`) from the client ids in `config/calendar-oauth.json` plus the Google
   desktop client secret from `UNWIND_GOOGLE_CLIENT_SECRET` (set for the build only;
   the secret is never kept in the repo). Google's token endpoint needs it even with PKCE,
   so a build without it leaves Google out (shown as not set up); `scripts/verify_portable.py` fails such a
   build unless `--allow-no-google` is passed.

Until a provider has a `clientId`, Settings and Calendar show it as "not set up
yet" and its Connect button is disabled. Nothing else changes.

## Registering the apps

The released app ships with its own registrations (client ids in `config/calendar-oauth.json`). To build with your own, register the apps below, put the client ids in `config/calendar-oauth.json` and set the Google client secret in `UNWIND_GOOGLE_CLIENT_SECRET` for the build.

## Google

| Setting | Value |
|---|---|
| API | Google Calendar API enabled on the project |
| Consent screen | External |
| Scopes | `openid`, `https://www.googleapis.com/auth/userinfo.email`, `https://www.googleapis.com/auth/calendar.events.owned` (events on calendars the user owns; sync only uses the primary calendar) |
| Client | type **Desktop app** |

Known limits while a Google app is in Testing: only listed test users can connect, and Google expires their refresh tokens after 7 days (reconnect weekly). Leaving Testing needs Google's verification of the `calendar.events.owned` scope.

## Microsoft 365 / Outlook

| Setting | Value |
|---|---|
| App | an Entra app registration |
| Account types | Any Entra ID tenant + personal Microsoft accounts (sign-in through `/common`) |
| Redirect | Mobile and desktop applications, `http://localhost`; public client flows **on**; no secret |
| Graph delegated permissions | `Calendars.ReadWrite`, `email`, `offline_access`, `openid`, `User.Read` (none need admin consent by default) |

Known limit: an app without a **verified publisher** can still be used by personal Outlook.com accounts and most work tenants, but work tenants that only allow consent to verified publishers show "Need admin approval"; their IT admin must approve the app once.

## What syncs

- Events from 60 days back to 90 days ahead, every 10 minutes and after each
  change in the app.
- Changes made in UnWind (create, edit, delete) are pushed first, then
  the calendar is read back. A change waiting to be pushed is never overwritten
  by the read.
- Tokens are stored only in the encrypted library and are never exported.
- Disconnecting removes the account's tokens and its events from this PC; it
  does not change the calendar itself.
