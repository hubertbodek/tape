# Library and recording viewer

## Sub-features

- Library `/`: heading "Recordings", cards with poster, duration badge, title (or "Untitled recording"), tape `#number`, date and "<lang> transcript", status badge when not ready, **Copy ref** button (`tape://<n>/<slug>`), draggable card (`text/plain` = ref); header shows "Browser: <name>" or "No browser extension connected"; **Titles** button (opens the **Local AI titles** dialog, `/titles`); **Connect agent** button; empty state with ⌃⌥⌘R hint.
- Live updates through Server-Sent Events (`/api/stream`): new, stopped, processed and renamed recordings appear without reload. The page holds one stream connection (`useDaemonStream` in `apps/ui/src/queries.ts`), which invalidates the TanStack Query cache; the titles dialog's Ollama pull progress arrives on the same stream (`titles` event).
- Recording `/r/<id>` (plus `?at=<ms>` and `?event=<index>` from `/open?ref=tape://...`): video with poster, editable title (saved on blur/Enter via `PATCH`; a renamed title is never replaced by auto-titling), Voiceover card synced to playback, facts line (date, duration, size, microphone, transcript, browser), the ref's token count (`~1.2k tokens`, what `get_recording` returns for that ref, counted by `GET /api/recordings/<id>/tokens` once the recording is ready; a screenshot's adds its picture), **Copy ref for agent**, playhead moment copy (`⇧C` / transport button → `tape://<n>/@M:SS`).
- Event panel: tabs Timeline / Network / Console / Transcript with counts, **Filter…** box (on the Timeline it also matches the on-screen text in `ocr.json`, as `screen` rows at their keyframe), rows that seek the video, expand to URL/status/bodies/headers, copy their `tape://<n>#<index>` (or `@M:SS`) ref on click, and drag out with `text/plain` set to that ref.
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
| Token count      | `[data-testid=ref-tokens]` (the tag style shows it in capitals; compare its text case-blind)                        |

`journey.ts` checks the viewer on the real recording the extension captured: a library open in its own browser through the whole recording shows the card as `recording`, then ready with poster and duration, with one page load and one stream; rows render on `/r/<id>` with the 500 request and the tab switch, each page opens exactly one `/api/stream` request (every hook shares the one `useDaemonStream` opens; see `apps/ui/src/queries.ts`), the library lists exactly one card for the recording and shows the generated title live, and cold loads on Slow 4G (cache disabled, 1440px) score CLS < 0.05 on `/r/<id>` (the 16:10 video placeholder may leave a sliver when the video is another shape) and < 0.01 on `/`, `/setup` and `/doctor` (first-run versions: [`setup.md`](setup.md)) and on `/` with the window's header (bridge stand-in: Back/Forward and Record slots); a failing check names the shifted elements. A cold `/titles` load opens the dialog at its final size: CLS misses a centred dialog that grows (it moves by its transform), so the check records the dialog's top and height every settled frame and wants one value. Screenshots: `$RUN/evidence/ui/library-live-ready.png`, `recording.png`, `library.png`, `library-after-restart.png`.

The rest of the viewer runs in the e2e suites ([`e2e/README.md`](../../../../e2e/README.md)), in Chromium and WebKit, against an isolated daemon per browser with a seeded library (`npm run daemon -w @tape/e2e`): the player (no native controls, Play, Space/K, click, TapeStrip seek, the keys, event rows, speed menu, volume, tooltips, focus), view modes (theater, side panel, tape sizes, captions, full screen and its idle controls, the shortcut sheet), renames from outside and typed in the viewer, the library's live rename, **Copy ref** and card drag, the header **Copy ref** and its token count (and the count following a rename), Shift+C and **Copy moment ref**, event-row copy and drag, `/open?ref=` deep links to a moment and to an event, the **Local AI titles** dialog and its **Copy prompt**, 320px fit, and the window header's Back/Forward with a stand-in for the bridge (Navigation API in place of KVO). Fixture data (`npm run viewer -w @tape/e2e`) covers the empty, worst-case and thousand-recording libraries and the light and dark screenshots.

## Worst-case data on the dev server

`npm run dev -w @tape/ui`, then add `?data=worst` (or `demo`, `empty`, `one`, `huge`) to any URL. A bottom toggle switches datasets; the choice survives navigation and reload. The fixtures live in `apps/ui/src/dev/fixtures.ts` and enter through `api.ts`, so the components see the same shapes the daemon returns. Production builds leave them out (`import.meta.env.DEV`). No daemon is needed in fixture mode.

For UI work with hot reload against a run: `TAPE_PORT=$TAPE_PORT npm run dev -w @tape/ui` (Vite on :5173 proxies `/api` to the run's daemon).

## Gotchas

- The library heading renders before the list fetch resolves (skeleton cards). Wait on the card link, not the heading.
- The daemon serves `apps/ui/dist`. A stale or missing build shows old UI or the "Tape UI is not built" page; `launch.sh` builds only when `dist` is missing, so run `npm run build` after UI changes.
- **Copy ref** in a browser uses the Clipboard API, which headless Chromium refuses until the context grants `clipboard-read`/`clipboard-write`; the e2e config grants them (WebKit only `clipboard-read`; it allows writes) and the tests read the ref back. Copy buttons confirm in place ("Copied" with a check for 1.6 s); only a failed copy raises a toast. In the Tape window it goes through the native bridge (human step).
- Title rename saves on blur; type, then press Enter or click elsewhere, then check `GET /api/recordings/<id>` → `title`.
- Vite's dev server (:5173) is shared and `strictPort`; check it is free before starting one.
- `DELETE /api/recordings/<id>` sends no stream event, so an open library keeps the card until a reload; the viewer then shows "Recording unavailable".
- **Connect agent → Add** runs agent CLIs and edits configs under `HOME`. In a run that is `$RUN/fake-home`; verify the written file there.
