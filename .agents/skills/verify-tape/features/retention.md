# Data retention

## Sub-features

- The daemon keeps the setting in `<TAPE_HOME>/settings.json` (`apps/daemon/src/core/retention.ts`): `retentionDays` is 7, 14 (default), 30, 90 or `null` (Never). `GET /api/settings` returns `TapeSettings`; `PUT /api/settings` takes `{ retentionDays }` and/or `{ dismissNotice: true }`, refuses other values with 400, and (as a non-GET) refuses a foreign `Origin` with 403.
- Cleanup: on daemon start, about daily after that (checked hourly against the wall clock), and right after a `PUT` that changes the limit. Recordings older than the limit, counted from `createdAt`, go where Delete sends them (`trash()` in `server.ts`: `~/.Trash/tape-<id>`, or `<id>.deleted-<ms>` under a `TAPE_HOME`). Never the running recording, one with status `recording` or `processing`, or one with a processing job running. `/api/stream` sends `event: removed` with `{ ids }` (retention, Delete and a discarded recording alike) and `event: settings` with the new `TapeSettings` after a `PUT`; the UI's `useDaemonStream` (`apps/ui/src/queries.ts`) drops the cards from the cached list and refetches.
- Upgrade: the first start without `settings.json` on a library that already holds recordings writes `retentionStartsAt` 7 days ahead and clears nothing before then. `GET /api/settings` carries `notice: { at, count }` until it is dismissed, a limit is saved, or the date passes; the library shows it with a link to Settings. A new, empty library starts without a grace period.
- Once moved, a recording is gone from the library, `/api/recordings`, MCP `list_recordings` and the menu's Recent list (the app reads `/api/recordings`).

## How to get to it (user POV)

1. **Settings…**: the gear at the right of the window's header, ⌘, (Tape menu, while the window is in front), the menu bar item **Settings…**, `open tape://settings`, or http://localhost:47823/settings.
2. Pick a limit, read the line next to **Save** (how many recordings it moves now), press **Save**.
3. After updating from a build without retention: the library shows "Tape now clears recordings after 2 weeks. N recordings will be moved to the Trash on <date>." with **Change this in Settings** and **Dismiss**.

## Driving it with journey.ts

`journey.ts` section 14b. Age only comes from time passing, so it seeds a library an older build would have left: copies of the run's own recording under `$RUN/retention/home/recordings/` with `createdAt` set back (30, 10 and 400 days, plus one from today), and no `settings.json`. Then it starts the checkout's daemon (or a release app's) on that home and drives the real path: the start pass, the library notice, a cold Slow 4G load of the library and `/settings` at 1440 and 390 px (CLS < 0.01), a real recording started over the API and dated back 30 days on disk (never moved, then discarded), a second window with the library open, **Change this in Settings**, choosing 1 week, **Save** (the open library must drop the moved card without a reload), the library through the header, MCP `list_recordings` against that home, a restart with a 10-day-old copy, then Never saved in Settings and a restart with a 400-day-old copy.

| Target             | Selector                                                                           |
| ------------------ | ---------------------------------------------------------------------------------- |
| Upgrade notice     | `getByTestId("retention-notice")`                                                  |
| Retention section  | `getByTestId("settings-retention")`                                                |
| A choice           | `[data-retention='7' \| '14' \| '30' \| '90' \| 'never']` (label, holds the radio) |
| What Save will do  | `getByTestId("retention-preview")`                                                 |
| Header entry point | `getByRole("link", { name: "Settings" })`                                          |
| Loading (slow)     | `getByTestId("settings-loading")`                                                  |

Single calls: `curl -s "http://127.0.0.1:$TAPE_PORT/api/settings"`, `curl -s -X PUT -H 'content-type: application/json' -d '{"retentionDays":7}' "http://127.0.0.1:$TAPE_PORT/api/settings"`.

## Gotchas

- The start pass runs right after the daemon listens and queues behind nothing but the waiting-transcript pass; give it a moment (the journey waits 1.5 s) before reading the folder.
- The run's main daemon starts on an empty home, so it never gets a grace period; the upgrade path needs a home with recordings and no `settings.json`.
- The notice's date follows the browser's locale ("December 13", "13 grudnia"); match the day, not an English month.
- Under a `TAPE_HOME` nothing reaches `~/.Trash`: look for `<id>.deleted-<ms>` next to the recordings. Unit tests pass `trashDir` instead.
- The library and Settings render nothing below their heading until `/api/settings` (and, for Settings, `/api/recordings`) answer, so they do not shift; a CLS check that waits on a skeleton instead of `retention-preview` or a card passes for the wrong reason.
- The daily pass is covered by `apps/daemon/test/retention.test.ts` (`retentionCheckMs` and a fake clock), not by the journey.
