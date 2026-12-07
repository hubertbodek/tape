# Library and recording viewer

## Sub-features

- Library `/`: heading "Recordings", cards with poster, duration badge, title (or "Untitled recording"), tape `#number`, date and "<lang> transcript", status badge when not ready, **Copy ref** button (`tape://<n>/<slug>`), draggable card (`text/plain` = ref); header shows "Browser: <name>" or "No browser extension connected"; **Titles** button (opens the **Local AI titles** dialog, `/titles`); **Connect agent** button; empty state with ⌃⌥⌘R hint.
- Live updates through Server-Sent Events (`/api/stream`): new, stopped, processed and renamed recordings appear without reload. The page holds one stream connection (`useDaemonStream` in `apps/ui/src/queries.ts`), which invalidates the TanStack Query cache; the titles dialog's Ollama pull progress arrives on the same stream (`titles` event).
- Recording `/r/<id>` (plus `?at=<ms>` and `?event=<index>` from `/open?ref=tape://...`): video with poster, editable title (saved on blur/Enter via `PATCH`; a renamed title is never replaced by auto-titling), Voiceover card synced to playback, facts line (date, duration, size, microphone, transcript, browser), **Copy ref for agent**, playhead moment copy (`⇧C` / transport button → `tape://<n>/@M:SS`).
- Event panel: tabs Timeline / Network / Console / Transcript with counts, **Filter…** box, rows that seek the video, expand to URL/status/bodies/headers, copy their `tape://<n>#<index>` (or `@M:SS`) ref on click, and drag out with `text/plain` set to that ref.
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
| Card copy button | `getByRole("button", { name: "Copy ref for an agent" })`                                                            |
| Event rows       | `[data-event]`, by kind `[data-event="network"]`, `"console"`, `"say"`, `"click"`… ; expand with the row's `button` |
| Event tabs       | `getByRole("tablist", { name: "Events" })`, tabs "Timeline", "Network", "Console", "Transcript"                     |
| Filter           | `getByRole("textbox", { name: "Filter events" })`                                                                   |
| Title            | `getByRole("textbox", { name: "Recording title" })`                                                                 |
| Video            | `video` (seek with `currentTime`)                                                                                   |

`journey.ts` checks: a library open in its own browser through the whole recording shows the card as `recording`, then ready with poster and duration, with one page load and one stream; rows render on `/r/<id>`, a network row with "500" exists and expands, the playhead takes a new position every frame during playback, each page opens exactly one `/api/stream` request (every hook shares the one `useDaemonStream` opens; see `apps/ui/src/queries.ts`), a `PATCH` rename shows up in the open viewer (field and tab title) and library without a reload, a rename typed in the viewer saves to the daemon and stays in the field, the library lists exactly one card for the recording, the card's **Copy link** turns into "Copied" and puts the link on the clipboard, at 320px the card stays inside its column and `/r/<id>` has no horizontal overflow, and cold loads on Slow 4G (cache disabled, 1440px) score CLS < 0.05 on `/r/<id>` (the 16:10 video placeholder may leave a sliver when the video is another shape) and < 0.01 on `/`, `/setup` and `/doctor` (first-run versions: [`setup.md`](setup.md)) and on `/` with the window's header (bridge stand-in: Back/Forward and Record slots); a failing check names the shifted elements. The library card shows the generated title live, the **Local AI titles** dialog (`/titles`) shows the engine and privacy note on the page's one stream and its **Copy prompt** confirms on the button and copies the setup prompt, and a cold `/titles` load opens the dialog at its final size: CLS misses a centred dialog that grows (it moves by its transform), so the check records the dialog's top and height every settled frame and wants one value. The header shows no Back/Forward in a browser tab; with a stand-in for the window's bridge (Navigation API in place of KVO) Back/Forward start disabled, Back from `/r/<id>` lands on the library at its scroll position and Forward returns, then they walk recording → `/setup` (full load, as the app opens it) → **Library** → `/doctor` (full load) back to the recording and forward again, each stop showing its page with the right buttons enabled (`header-back-forward.png`). Screenshots: `$RUN/evidence/ui/library-live-ready.png`, `header-back-forward.png`, `recording.png`, `library.png`, `library-copied.png`, `library-after-restart.png`, `recording-320.png`, `library-320.png`, `titles.png`.

## Worst-case data on the dev server

`npm run dev -w @tape/ui`, then add `?data=worst` (or `demo`, `empty`, `one`, `huge`) to any URL. A bottom toggle switches datasets; the choice survives navigation and reload. The fixtures live in `apps/ui/src/dev/fixtures.ts` and enter through `api.ts`, so the components see the same shapes the daemon returns. Production builds leave them out (`import.meta.env.DEV`). No daemon is needed in fixture mode.

For UI work with hot reload against a run: `TAPE_PORT=$TAPE_PORT npm run dev -w @tape/ui` (Vite on :5173 proxies `/api` to the run's daemon).

## Gotchas

- The library heading renders before the list fetch resolves (skeleton cards). Wait on the card link, not the heading.
- The daemon serves `apps/ui/dist`. A stale or missing build shows old UI or the "Tape UI is not built" page; `launch.sh` builds only when `dist` is missing, so run `npm run build` after UI changes.
- **Copy link** in a browser uses the Clipboard API, which headless Chromium refuses until the context grants `clipboard-read`/`clipboard-write`; the journey grants both and reads the link back. Copy buttons confirm in place ("Copied" with a check for 1.6 s); only a failed copy raises a toast. In the Tape window it goes through the native bridge (human step).
- Title rename saves on blur; type, then press Enter or click elsewhere, then check `GET /api/recordings/<id>` → `title`.
- Vite's dev server (:5173) is shared and `strictPort`; check it is free before starting one.
- `DELETE /api/recordings/<id>` sends no stream event, so an open library keeps the card until a reload; the viewer then shows "Recording unavailable".
- **Connect agent → Add** runs agent CLIs and edits configs under `HOME`. In a run that is `$RUN/fake-home`; verify the written file there.
