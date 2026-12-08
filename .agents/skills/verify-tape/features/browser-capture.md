# Browser capture (extension)

## Sub-features

- fetch and XHR: method, URL, status, timing, request and response headers and bodies (text up to 200 KB), from the page hook (`page-hook.js`, MAIN world).
- `authorization`, `cookie` and similar request headers stored as `[redacted]`.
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
- Checks in `summary.json`: one POST `/api/save` with 500 and both bodies, `authorization: [redacted]`, XHR body, document 200, navigation, 404 image, console.error, exception, click selector `button[data-testid="save-button"]`, email typed, password masked, tab events (start tab, switch to the other tab and back), browser named by its app, no `secret-token` / `hunter22` anywhere in `events.jsonl`.
- React components: step 9b of the journey starts Tape's own viewer on the Vite dev server (React 19, `e2e/viewer.vite.config.ts`, proxying to the run's daemon), records a second recording in which it clicks the Tape logo, and checks the click names `… > Header > Link` with the `<a` line in `src/router.tsx`, that no `/src/*.tsx` request shows up as network traffic, and the MCP timeline. It then clicks **Connect agent** while `context.route` holds the worker's fetch of that module, stops the recording, and checks the click is still stored with its components. Evidence: `recording/react-events.json`, `mcp/get_recording-react.txt`, `ui/react-dev-viewer-during-recording.png`.
- More cases (all-tabs vs active-tab switching, tabs opened before the extension, React 19 dev and production builds, React 18 fibers, a Next.js App Router fiber tree and a click still mapping at stop in `extension-react.e2e.test.ts`): `apps/daemon/test/e2e/`, run with `npm run test:e2e`.

## Gotchas

- The extension hard-codes `127.0.0.1:47823`. An unrewritten copy talks to the user's real daemon and writes into their library.
- Events are kept only inside the recording window ± 1.5 s, and after processing the window is `startedAtMs + video duration`. A video shorter than the interaction silently drops the late events; a page loaded before start is not in the recording (that is why the journey reloads after starting).
- With `activeTab`, only the tab in front is captured: `bringToFront()` before acting, and a background tab's requests are correctly absent.
- The WebSocket upgrade accepts only the pinned extension IDs in `apps/daemon/src/core/extension.ts` (`eadginnlmnbjmbijlfekmiejefbhecfa` for unpacked copies, plus `CHROME_WEB_STORE_ID` once published, plus `TAPE_CHROME_WEB_STORE_ID` / `TAPE_EXTENSION_IDS` from the environment) or clients without an Origin; a page or foreign extension gets 403. Chrome derives the unpacked ID from the `key` in `manifest.json`, so a copied folder keeps it; `scripts/pack-extension.mts` strips `key` for the Chrome Web Store zip.
- Requests to the daemon itself are filtered out by the extension (`sw.js`), by port; rewriting the port keeps that filter correct.
- The extension's service worker sleeps; the daemon pings every 20 s. After a daemon restart the extension retries with backoff (0.5 s up to 10 s) and reconnects within seconds; a worker that slept meanwhile comes back on its 30 s alarm. Wait on `/api/health`, not a fixed sleep.
