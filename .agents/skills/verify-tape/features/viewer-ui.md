# Library and recording viewer

## Sub-features

- Library `/`: heading "Recordings", cards with poster, duration badge, title (or "Untitled recording"), date and "<lang> transcript", status badge when not ready, **Copy link** button; header shows "Browser: <name>" or "No browser extension connected"; **Connect agent** button; empty state with ⌃⌥⌘R hint.
- Live updates through Server-Sent Events (`/api/stream`): new, stopped, processed and renamed recordings appear without reload.
- Recording `/r/<id>`: video with poster, editable title (saved on blur/Enter via `PATCH`), Voiceover card synced to playback, facts line (date, duration, size, microphone, transcript, browser), **Copy link for agent**.
- Event panel: tabs Timeline / Network / Console / Transcript with counts, **Filter…** box, rows that seek the video and expand to URL, status, bodies and headers.
- Connect agent `/connect`: agent list with **Add**, manual command/JSON.
- The same build runs in a browser and in the Tape window (WKWebView); app-only controls (record button, native copy, header **Back** / **Forward**) appear only in the window.
- Header **Back** / **Forward** (window only): enabled from the app's `canGoBack` / `canGoForward` (`tape:history` event + `history` query, `apps/ui/src/native.ts`); Back to the library returns to its scroll position.

## How to get to it (user POV)

1. Menu bar → **Open Library** (⌘L), or http://localhost:47823 in a browser.
2. Click a card, or paste a recording link into the browser.
3. Click a red row (a 500) to see its bodies; play the video to follow the voiceover.

## Driving it with Playwright

```sh
source "$RUN/run.env"
node apps/daemon/scripts/ui-screenshots.ts "http://localhost:$TAPE_PORT" <id> "$RUN/evidence/ui"   # light + dark, library + recording with the 500 row open
```

Selectors (from `apps/ui/src`):

| Target           | Selector                                                                                                            |
| ---------------- | ------------------------------------------------------------------------------------------------------------------- |
| Library heading  | `getByRole("heading", { name: "Recordings" })`                                                                      |
| A recording card | `a[href="/r/<id>"]`                                                                                                 |
| Card copy button | `getByRole("button", { name: "Copy link for an agent" })`                                                           |
| Event rows       | `[data-event]`, by kind `[data-event="network"]`, `"console"`, `"say"`, `"click"`… ; expand with the row's `button` |
| Event tabs       | `getByRole("tablist", { name: "Events" })`, tabs "Timeline", "Network", "Console", "Transcript"                     |
| Filter           | `getByRole("textbox", { name: "Filter events" })`                                                                   |
| Title            | `getByRole("textbox", { name: "Recording title" })`                                                                 |
| Video            | `video` (seek with `currentTime`)                                                                                   |

`journey.ts` checks: rows render on `/r/<id>`, a network row with "500" exists and expands, the library lists exactly one card for the recording and opens exactly one `/api/stream` (every hook shares it; see `apps/ui/src/api.ts`), and at 320px the card stays inside its column and `/r/<id>` has no horizontal overflow; the header shows no Back/Forward in a browser tab, and with a stand-in for the window's bridge (Navigation API in place of KVO) Back/Forward start disabled, Back from `/r/<id>` lands on the library at its scroll position and Forward returns (`header-back-forward.png`). Screenshots: `$RUN/evidence/ui/recording.png`, `library.png`, `recording-320.png`, `library-320.png`.

## Worst-case data on the dev server

`npm run dev -w @tape/ui`, then add `?data=worst` (or `demo`, `empty`, `one`, `huge`) to any URL. A bottom toggle switches datasets; the choice survives navigation and reload. The fixtures live in `apps/ui/src/dev/fixtures.ts` and enter through `api.ts`, so the components see the same shapes the daemon returns. Production builds leave them out (`import.meta.env.DEV`). No daemon is needed in fixture mode.

For UI work with hot reload against a run: `TAPE_PORT=$TAPE_PORT npm run dev -w @tape/ui` (Vite on :5173 proxies `/api` to the run's daemon).

## Gotchas

- The library heading renders before the list fetch resolves (skeleton cards). Wait on the card link, not the heading.
- The daemon serves `apps/ui/dist`. A stale or missing build shows old UI or the "Tape UI is not built" page; `launch.sh` builds only when `dist` is missing, so run `npm run build` after UI changes.
- **Copy link** in a browser uses the Clipboard API, which headless Chromium may refuse without permission; the toast is not proof the pasteboard changed. In the Tape window it goes through the native bridge (human step).
- Title rename saves on blur; type, then press Enter or click elsewhere, then check `GET /api/recordings/<id>` → `title`.
- Vite's dev server (:5173) is shared and `strictPort`; check it is free before starting one.
- **Connect agent → Add** runs agent CLIs and edits configs under `HOME`. In a run that is `$RUN/fake-home`; verify the written file there.
