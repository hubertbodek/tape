# Screenshots

## Sub-features

- **Capture (Tape.app)**: an area, a window or the screen under the pointer, taken with `SCScreenshotManager` at the display's native pixels (`apps/macos/Sources/Tape/Capture/`). Three ways in: the global shortcut (⌃⌥⌘S by default, changed under **Settings…** → **Screenshots**), the menu bar items **Screenshot Area / Window / Full Screen**, and `open tape://capture` (`/area`, `/window`, `/screen`). In the overlay, drag picks an area, Space switches between area and window, Esc cancels. Tape's own overlay and thumbnail never appear in the picture.
- **Thumbnail**: bottom right of the screen for 7 s (paused while the pointer is over it): **Copy** (the picture), **Copy Ref** (`tape://N`), **Edit**; a click opens the editor, a drag carries the PNG file.
- **Editor (Tape.app)**: arrow, rectangle, text, blur, pixelate, crop, undo and redo, in a native window. **Done** (⌘↩) and closing the window save; **Copy** puts the flattened picture on the clipboard.
- **Storage**: `POST /api/screenshots?mode=&scale=&scope=&app=&capturedAtMs=` with the PNG as the body makes `recordings/<id>/` with `kind: "screenshot"` in `meta.json`, the next `tape://N`, `original.png`, `image.png` and `poster.jpg`. The editor saves with `PUT /api/recordings/<id>/annotations?staged=1` (what was drawn, as data; kept aside) and then `PUT /api/recordings/<id>/image?annotations=staged` (the flattened PNG), which publishes `image.png` and `annotations.json` together and raises `screenshot.revision`; a save that fails halfway changes nothing. Without the query each PUT stores its file at once. `original.png` never changes. Retention, Delete and rename work as on a recording.
- **Context**: when `app` names a connected browser (or is absent), the daemon asks that browser's extension for a snapshot: the tab in front, console errors and warnings, failed `fetch`/XHR with bodies, failed documents and assets, from the 5 minutes before the picture. The extension keeps those in the page's memory while nothing records and sends them only on that request. Headers are redacted as in a recording. With another app in front, the screenshot has no page and no events.
- **MCP**: `get_recording` returns the overview text and `image.png` as a JPEG; `get_frames` returns the picture at a `size` or a `region`; `get_network`, `get_console` and `get_events` read the context; `list_recordings` takes `kind`. Nothing reads `original.png`.
- **Viewer**: the library marks screenshot cards and, once it holds one, filters by kind; `/r/<id>` shows the picture with its page and context rows, and **Edit** in the Tape window.

## How to get to it (user POV)

1. Press ⌃⌥⌘S (or menu bar → **Screenshot Area**), drag over the part of the screen that shows the problem.
2. The thumbnail appears; click it, draw an arrow at the problem, pixelate what must stay private, press **Done**.
3. Paste the ref (`tape://N`, from **Copy Ref** or the library card) to an agent, or open the library and click the card.

## Driving it with journey.ts and e2e

`journey.ts` section 13c drives everything behind the app: a page in the real extension fails while nothing records, then the journey sends a PNG to `POST /api/screenshots` as `Daemon.swift` `createScreenshot` does, reads the files in `$TAPE_HOME/recordings/<id>/`, reads the screenshot over stdio MCP, replays the editor's save (`saveScreenshot`), takes a second one with `app=Finder`, and opens the viewer and the library. Evidence: `evidence/screenshot/` (stored files), `evidence/mcp/screenshot-*.txt`, `evidence/frames/screenshot*.jpg`, `evidence/ui/screenshot.png`, `evidence/ui/library-*-screenshots*.png`.

The viewer's behaviour is in `e2e/daemon/screenshot.e2e.ts` (the kind filter, the page, a picture saved while the page is open, the shortcut in Settings with a bridge stand-in). The picture's rendering (annotations, crop, redaction leaving no original pixel) and the editor's canvas are Swift tests: `swift test --filter 'Annotation|EditorCanvas'` in `apps/macos`; `TAPE_EDITOR_SNAPSHOT=<file.png>` makes `EditorCanvasTests` write what the canvas draws.

| Target                     | Selector                                                                                           |
| -------------------------- | -------------------------------------------------------------------------------------------------- |
| The picture                | `[data-testid=screenshot] img` (`src` ends in `image.png?v=<revision>`)                            |
| Page in front              | `[data-testid=screenshot-page]`                                                                    |
| Context summary            | `[data-testid=screenshot-context-summary]`                                                         |
| A context row              | `[data-event='network' \| 'console']`; its toggle is the row's `> button`                          |
| Library filter             | `[data-testid=library-kind]`, buttons **All**, **Recordings**, **Screenshots** with `aria-pressed` |
| A screenshot's card        | `[data-slot=card][data-kind=screenshot]`                                                           |
| Shortcut in Settings (app) | `[data-testid=settings-screenshots]`, `[data-testid=capture-hotkey]`                               |

Single calls:

```sh
source "$RUN/run.env"
curl -s -X POST -H 'content-type: image/png' --data-binary @shot.png \
  "http://127.0.0.1:$TAPE_PORT/api/screenshots?mode=area&scale=2&scope=activeTab&capturedAtMs=$(($(date +%s) * 1000))"
$S/mcp.sh "$RUN" get_recording '{"recording":"tape://2"}' "$RUN/evidence/frames"
```

## Gotchas

- The extension remembers errors per page, in the page. A page opened before the extension loaded has none until it reloads; the journey opens a fresh page and fails it _before_ the screenshot, as a user would have.
- `app` decides who is asked. With `app=Finder` no browser is asked, so an empty context is correct there; without `app`, every connected browser is. A check for "no events" must name another app, or it passes because the extension was asleep.
- The service worker may be asleep after the journey's long middle part: wait for `/api/health` to list an extension before the POST, or the screenshot is stored with no context (correct behaviour, wrong proof).
- `image.png` equals `original.png` until the first save. A check that the editor's save worked compares `image.png` with the saved bytes _and_ `original.png` with the first upload.
- The viewer keys the picture's URL on `screenshot.revision`; reading `naturalWidth` right after a save races the reload, so poll it.
- The library shows the kind filter only when it holds a screenshot. On the e2e suite's shared library a screenshot would move every other test's cards: screenshot tests use `own`.
- The stand-in ffmpeg of the e2e library exits 1: a screenshot there has no `poster.jpg` and is still `ready` (the daemon logs it). The journey, with a real ffmpeg, checks the poster.
- The app's part is a human step (SKILL.md → Human steps): the isolated run cannot press a global shortcut, draw on the overlay or open the editor window.
