# Browser capture (extension)

## Sub-features

- fetch and XHR: method, URL, status, timing, request and response headers and bodies (text up to 200 KB), from the page hook (`page-hook.js`, MAIN world).
- `authorization`, `cookie` and similar request headers stored as `[redacted]`.
- Server-Sent Events (`EventSource`, and `fetch` responses with `text/event-stream`) and WebSockets: one `network` event per connection (`resourceType` `eventsource`, `websocket` or `fetch`) carrying `stream: { messages, total, bytes, dropped?, closedAt?, closeCode?, closeReason? }`. Messages have `t`, `dir` (`in`, `out`, `info` for open/error/close), SSE `event` and `id`, and `data` (8 KB each, binary as `[binary, N B]`). Caps per connection: 500 messages or 256 KB, then counted only (`apps/daemon/src/core/stream.ts`, mirrored in `page-hook.js`).
- Documents and failed assets (404 image, blocked script) from `chrome.webRequest` (`requestId` starting with `w`); the webRequest copy of a hooked fetch/XHR is dropped, so each API call appears once.
- Console: every level, uncaught errors (`origin: "exception"`) and unhandled rejections, with stacks.
- Clicks with a CSS selector (prefers `data-testid`) and label; typed values on change; password and card fields masked (`••••••••`).
- On React pages, a click's `component`: up to 5 component names (outermost first) and, in development builds, the source of the clicked element's JSX. React 18 gives it directly (`_debugSource`); React 19 gives a stack position in the served code (`_debugStack`), which the service worker maps through the script's source map (`sourcemap.js`, same-origin scripts only); a `webpack-internal:///` position (webpack eval builds, Next.js `--webpack`) is mapped through the module's inline map found in the page's own scripts. Server components (Next.js App Router) come from `_debugInfo` by name; Next.js's own components (chunks named after `node_modules`, `<anonymous>` frames) are skipped. relay.js asks page-hook.js synchronously (`__tape_inspect` → `__tape_component`), so the click is still one event. Minified production names (one or two letters) and props/state are never recorded.
- Navigations (including reloads).
- Tab switches: a `tab` event (URL, title) each time another tab comes to the front, and one with `initial: true` for the tab in front at start.
- Capture scope: `activeTab` (default, follows the tab in front) or `allTabs`; stored as `meta.captureScope`; the browser named in `meta.sources` by the app that owns the extension's socket (Helium, Arc…), not only by the brand the extension reports.
- Passive until the daemon says a recording runs; tabs opened before the extension loaded get the hook injected on start.
- Unpacked copies stamped with `version.json` self-reload once when the daemon's hash differs; Chrome Web Store copies (manifest carries `update_url`) never self-reload.

## How to get to it (user POV)

1. Load the extension unpacked from `apps/extension/` (human step in the user's browser); the popup shows "Connected to Tape on this Mac" and the library header shows "Browser: <name>".
2. Have the app open in a tab, start a recording (⌃⌥⌘R), reproduce the bug, stop.
3. Open the link: the Network and Console tabs and the timeline show what happened, with bodies under failed requests.

## Driving it with Playwright + journey.ts

```sh
node .agents/skills/verify-tape/scripts/journey.ts "$RUN" --no-speech   # capture only, faster
```

- Extension: copied to `$RUN/extension`, `47823` rewritten to the run port in `sw.js` and `popup.js`, loaded with `--disable-extensions-except=<dir> --load-extension=<dir>` into `chromium.launchPersistentContext("$RUN/chromium-profile", { channel: "chromium" })`. `channel: "chromium"` is what makes extensions work headless.
- Connected when `GET /api/health` → `extensions: [{ name: "Chromium 159", … }]`.
- Start: `POST /api/recordings {"captureScope":"activeTab"}`; the extension gets `{type:"start"}` over `ws://127.0.0.1:<port>/ext`.
- Page actions: `page.reload()`, `page.fill("input[name=email]", …)`, `page.fill("input[name=pw]", …)`, `page.click("#save")`, then `other.bringToFront()` and back (a second tab opened before start).
- Read back: `GET /api/recordings/<id>/events` (indexed, windowed) or `$TAPE_HOME/recordings/<id>/events.jsonl` (raw).
- After the save, the test page opens `EventSource('/api/live')` (one `price` event, then the page closes it) and `WebSocket('/ws')` (sends `{"subscribe":"cart"}`, gets `{"cart":{"items":2}}`, closes 1000), plus `WebSocket('/ws?keep')`, which stays open and has the page's own `send` on the instance.
- Checks in `summary.json`: one POST `/api/save` with 500 and both bodies, the EventSource with its named event and "closed by the page", the WebSocket's open/sent/received/close in order, the `/ws?keep` frame sent through the page's own `send`, that `send` still on the socket and working after stop with `ws.constructor === WebSocket`, stream records kept apart in `events.jsonl`, `get_network` by index listing ↑/↓ frames, `get_events` with `fromMs`/`toMs` listing the SSE message, one timeline line per connection, the Network tab row expanding to its frames (`ui/network-websocket.png`), `authorization: [redacted]`, XHR body, document 200, navigation, 404 image, console.error, exception, click selector `button[data-testid="save-button"]`, email typed, password masked, tab events (start tab, switch to the other tab and back), browser named by its app, no `secret-token` / `hunter22` anywhere in `events.jsonl`.
- React components: step 9b of the journey starts Tape's own viewer on the Vite dev server (React 19, `e2e/viewer.vite.config.ts`, proxying to the run's daemon), records a second recording in which it clicks the Tape logo, and checks the click names `… > Header > Link` with the `<a` line in `src/router.tsx`, that no `/src/*.tsx` request shows up as network traffic, and the MCP timeline. It then clicks **Connect agent** while `context.route` holds the worker's fetch of that module, stops the recording, and checks the click is still stored with its components. Evidence: `recording/react-events.json`, `mcp/get_recording-react.txt`, `ui/react-dev-viewer-during-recording.png`.
- More cases (all-tabs vs active-tab switching, tabs opened before the extension, React 19 dev and production builds, React 18 fibers, a Next.js App Router fiber tree and a click still mapping at stop in `extension-react.e2e.test.ts`, SSE via `fetch` read to the end or cancelled, binary frames, caps on a flooded socket, idle sockets left native, the page's own socket code — subclasses, `WebSocket.prototype.send` patches, its own `close` on an EventSource, constructor identity, immutable headers — compared with a browser without the extension, from `test/e2e/fixtures/stream-compat.html`): `apps/daemon/test/e2e/`, run with `bun run test:e2e`.

## Gotchas

- The extension hard-codes `127.0.0.1:47823`. An unrewritten copy talks to the user's real daemon and writes into their library.
- Events are kept only inside the recording window ± 1.5 s, and after processing the window is `startedAtMs + video duration`. A video shorter than the interaction silently drops the late events; a page loaded before start is not in the recording (that is why the journey reloads after starting).
- With `activeTab`, only the tab in front is captured: `bringToFront()` before acting, and a background tab's requests are correctly absent.
- The page hook sends a connection's messages as `kind: "stream"` records (every 250 ms or 50 messages) tied to its `network` event by `requestId`, source and tab. `events.jsonl` holds them as separate lines; `indexEvents` folds them into the connection and gives them no index, so recordings from before this keep their indexes. A record whose network event is missing is dropped.
- A connection the page opened before the recording started is not captured; the journey reloads first. Messages in the last ~500 ms before stop can be lost, like other events still in the extension's batches.
- Recording the Tape viewer itself does not loop: the daemon writes to `/api/stream` on recording and settings changes, never per batch of captured events, and the caps bound the viewer's own stream anyway.
- The WebSocket upgrade accepts only the pinned extension IDs in `apps/daemon/src/core/extension.ts` (`eadginnlmnbjmbijlfekmiejefbhecfa` for unpacked copies, plus `CHROME_WEB_STORE_ID` once published, plus `TAPE_CHROME_WEB_STORE_ID` / `TAPE_EXTENSION_IDS` from the environment) or clients without an Origin; a page or foreign extension gets 403. Chrome derives the unpacked ID from the `key` in `manifest.json`, so a copied folder keeps it; `scripts/pack-extension.mts` strips `key` for the Chrome Web Store zip.
- Requests to the daemon itself are filtered out by the extension (`sw.js`), by port; rewriting the port keeps that filter correct.
- The extension's service worker sleeps; the daemon pings every 20 s. After a daemon restart the extension retries with backoff (0.5 s up to 10 s) and reconnects within seconds; a worker that slept meanwhile comes back on its 30 s alarm. Wait on `/api/health`, not a fixed sleep.
- The service worker sends its buffer on a 300 ms timer, so a stop usually finds events still in it. It sends them before it lets the recording go, and the daemon takes them for `flushMs` (1.5 s) after it has recorded the stop. Each page's `relay.js` passes its events to the worker on a 250 ms timer of its own, and the worker drops what reaches it after it has handled the stop. To check an event from the moment before a stop, keep it back in the worker's `push` and put it in the buffer when the stop reaches `setRecording`, as the journey's `lastMoment` does: the worker's timer cannot send it first.
