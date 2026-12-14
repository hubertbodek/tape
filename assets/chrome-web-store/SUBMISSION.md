# Chrome Web Store submission kit (Tape Capture)

Everything needed to upload Tape Capture as an **Unlisted** Chrome Web Store item (#22), plus the checklist to wire the assigned item ID into Tape.

> Check that `PRIVACY.md` (added by #24) is merged on `main` before clicking **Submit for review**, so the privacy policy URL resolves publicly.

## 1. Build the upload zip

Run from the repository root:

```sh
bun run extension:pack
```

This writes `dist/tape-capture-<version>.zip` from `apps/extension/`. The zip is byte-for-byte reproducible across runs on the same Node/zlib version (sorted entries, fixed DOS timestamp `1980-01-01 00:00:00`, no OS extra fields) and makes four store-specific adjustments:

1. Strips `"key"` from `manifest.json`. The repo's `manifest.json` keeps `"key"` so unpacked developer copies stay pinned to `eadginnlmnbjmbijlfekmiejefbhecfa` (#12), and its private key was not kept. On a new item, the Chrome Web Store refuses a `key` field in `manifest.json` and generates its own key pair and 32-character ID.
2. Uses `assets/chrome-web-store/icon-128.png` (96x96 artwork + 16 px transparent padding) for `icons/128.png` inside the store zip per Chrome Web Store icon guidelines, while keeping `apps/extension/icons/128.png` unchanged for local unpacked copies.
3. Excludes `package.json`, `version.json`, and dotfiles, and rejects symlinks. `version.json` is the unpacked self-reload stamp and must never ship in a store package.
4. Validates MV3 structure, Chrome version bounds (1–4 integers `0..65535`, no leading zeros, not all zero), character limits (`name` <= 75, `description` <= 132), absence of `update_url`, every file referenced by `manifest.json`, and a 128x128 PNG at `icons/128.png`.

## 2. Create the developer account, upload the draft, and get the store ID

1. Open the [Chrome Web Store Developer Dashboard](https://chrome.google.com/webstore/devconsole/), sign in, pay the one-time registration fee, and verify your publisher email in **Account**.
2. Click **Add new item**, choose `dist/tape-capture-0.1.0.zip`, and upload it as a draft (do **not** submit for review yet).
3. Copy the 32-character item ID immediately from the dashboard URL or the **Package** tab.
4. Wire that ID into Tape **before** submitting for review (section 7), or provide a reviewer build that already accepts it, so the Chrome Web Store reviewer's extension can connect to Tape's daemon (which rejects unknown `chrome-extension://` origins with HTTP 403).

## 3. Store listing tab

### Metadata

- **Name** (read from `manifest.json`): `Tape Capture` (12 / 75 chars)
- **Summary** (read from `manifest.json`): `Sends this browser's network, console and clicks to Tape on this Mac while it records, and recent errors when it takes a screenshot.` (132 / 132 chars)
- **Primary category**: `Developer Tools`
- **Language**: `English`
- **Homepage URL**: `https://github.com/hubertbodek/tape`
- **Support URL**: `https://github.com/hubertbodek/tape/issues`

### Detailed description

Copy as plain text (the Chrome Web Store does not render HTML or Markdown):

```text
Tape Capture is the companion browser extension for Tape, an open-source macOS screen, voice, and browser recorder built for debugging with coding agents over MCP.

When you start a recording in Tape on your Mac, Tape Capture streams browser context from the tab you are reproducing a bug in directly to the local Tape daemon on 127.0.0.1:47823. When no recording is running, the extension sends nothing. It only keeps each page's most recent console errors and failed requests in the browser's memory, so that a screenshot you take in Tape can show what had just gone wrong; they leave the browser only at that moment, and only to Tape on your Mac.

What Tape Capture records during an active recording:
- Fetch and XHR requests with method, URL, status, duration, headers, and text request/response bodies (up to 200 KB)
- Document requests and failed subresources (404 images, blocked scripts, network errors)
- Console output at every level plus uncaught exceptions and unhandled promise rejections with stack traces
- Page navigations and single-page app route changes
- Clicks (with CSS selector and label) and form input changes

Built for local privacy:
- Everything stays on your Mac. The extension talks only to ws://127.0.0.1:47823/ext and sends nothing to external servers.
- By default ("Capture Active Tab Only" in Tape), only events from the front browser tab leave the browser.
- Form input change and click events mask password, card, CVC/CVV/CSC, and IBAN inputs in the page before leaving the tab (note: HTTP request/response bodies from recorded pages are not masked).
- Authorization, Cookie, Set-Cookie, and API/CSRF token headers are redacted by the local Tape daemon before writing recordings to disk.

Requirements:
- Tape for macOS (open source, MIT): https://github.com/hubertbodek/tape
- Works in Chrome, Helium, Arc, Brave, and other Chromium browsers.
```

### Graphic assets

All assets live in `assets/chrome-web-store/` and can be regenerated after UI or brand changes with `bun run --cwd apps/ui build && node assets/chrome-web-store/render-assets.mts`.

| Dashboard slot     | File                                                       | Dimensions | Format                                                     | Required           |
| ------------------ | ---------------------------------------------------------- | ---------- | ---------------------------------------------------------- | ------------------ |
| Store icon         | `assets/chrome-web-store/icon-128.png`                     | 128x128    | PNG with alpha (96x96 artwork + 16 px transparent padding) | Yes                |
| Screenshot 1       | `assets/chrome-web-store/screenshot-1-recording-popup.png` | 1280x800   | 24-bit RGB PNG (no alpha), full bleed                      | Yes (min 1, max 5) |
| Screenshot 2       | `assets/chrome-web-store/screenshot-2-viewer-network.png`  | 1280x800   | 24-bit RGB PNG (no alpha), full bleed                      | Optional           |
| Screenshot 3       | `assets/chrome-web-store/screenshot-3-connected-popup.png` | 1280x800   | 24-bit RGB PNG (no alpha), full bleed                      | Optional           |
| Small promo tile   | `assets/chrome-web-store/promo-small-440x280.png`          | 440x280    | 24-bit RGB PNG (no alpha), full bleed                      | Optional           |
| Marquee promo tile | `assets/chrome-web-store/promo-marquee-1400x560.png`       | 1400x560   | 24-bit RGB PNG (no alpha), full bleed                      | Optional           |

## 4. Privacy practices tab

### Single purpose description

```text
Captures browser network requests, console logs, navigations, clicks, and form changes during an active Tape recording and streams them to the local Tape companion app on the same Mac (ws://127.0.0.1:47823/ext).
```

### Permission justifications

Active-tab tracking and open-tab queries (`chrome.tabs.onActivated`, `chrome.tabs.query`, `sender.tab.url`) are covered by `<all_urls>` host permissions, so the `tabs` permission is not requested.

| Field in dashboard              | Text to paste                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `storage`                       | Stores local extension state in chrome.storage.local: a random local browser source ID, the active recording state (so content scripts know when to capture), connection status and live event counters for the popup, and the reload guard used by unpacked developer builds. Nothing is synced or sent to external servers.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `webNavigation`                 | Records top-level page navigations (onCommitted) and single-page application history changes (onHistoryStateUpdated) during an active recording so captured requests, console errors, and clicks align with the page URL on the recording timeline.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `webRequest`                    | Captures document requests, failed subresources (such as 404 images or blocked scripts), and fallback fetch/XHR metadata (status, timing, response headers) that page-level hooks cannot observe or that fire before content scripts run. Listeners only emit events while a recording is active and always ignore traffic to the local Tape daemon on 127.0.0.1:47823.                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `alarms`                        | Schedules a 30-second chrome.alarms wake-up (tape-reconnect) to reconnect the MV3 service worker's local WebSocket to ws://127.0.0.1:47823/ext if the Tape macOS app starts or restarts after the browser is already open.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `scripting`                     | Injects the bundled page-hook.js (MAIN world) and relay.js (isolated world) scripts via chrome.scripting.executeScript into tabs that were already open before the extension was installed or before a recording started, so users can record existing tabs without reloading them first.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Host permissions (`<all_urls>`) | Developers use Tape to record bugs on arbitrary origins: localhost dev servers on any port, staging domains, internal tools, and production sites. Recordings start from the macOS menu bar app or global shortcut rather than clicking the extension action icon, so the activeTab permission cannot grant access. Broad host permissions allow content scripts, chrome.scripting, chrome.tabs.query, and chrome.webRequest to track the active tab and capture network requests, console logs, and UI clicks on whichever site the user is debugging during a recording. Until the local Tape daemon signals an active recording, both content scripts send nothing; they keep the page's last console errors and failed requests in memory and hand them to the daemon only when the user takes a screenshot in Tape. |

### Remote code

Select: **No, I am not using remote code.**

Every script (`sw.js`, `page-hook.js`, `relay.js`, `popup.js`) is bundled inside the package. The extension never fetches or executes remote scripts, `eval()`, or `new Function()`.

### Data usage disclosures

Chrome Web Store policy treats data processed or stored locally on the user's device as handled user data, even though Tape sends nothing to external servers. Because Tape is a general-purpose local debugging recorder that captures HTTP request/response bodies, console output, and form input changes on whichever pages the user chooses to record, declare every category conservatively under one consistent rule (all sent only while recording, or as the recent errors of a screenshot the user takes, only to `127.0.0.1:47823`, and never transmitted off the machine). "Only while recording" in the table includes that screenshot case: console errors and failed requests with their bodies, never successful requests, clicks or typing:

| Category                            | Select  | Reason                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Personally identifiable information | **Yes** | Only while recording, sent only to `127.0.0.1:47823`. Form input changes (such as email fields) and HTTP request/response bodies or console logs from recorded pages can contain names, emails, or other PII.                                                                                                                                                                                                                                                               |
| Health information                  | **Yes** | Only while recording, sent only to `127.0.0.1:47823`. Tape does not access health APIs, but HTTP bodies and form inputs on a health application page recorded by the user are captured locally.                                                                                                                                                                                                                                                                             |
| Financial and payment information   | **Yes** | Only while recording, sent only to `127.0.0.1:47823`. `relay.js` masks form `change` and `click` events on inputs matching `card`, `cc-`, `cvc`, `cvv`, `csc`, or `iban`, but HTTP request/response bodies on checkout or payment pages are captured unmasked during a recording.                                                                                                                                                                                           |
| Authentication information          | **Yes** | Only while recording, sent only to `127.0.0.1:47823`. `relay.js` masks password and one-time-code inputs on `change` and `click`, and the local daemon (`apps/daemon/src/daemon/sanitize.ts`) redacts `authorization`, `proxy-authorization`, `cookie`, `set-cookie`, `x-api-key`, `x-auth-token`, `x-csrf-token`, and `x-xsrf-token` headers before saving to disk, but raw headers reach `127.0.0.1:47823` in transit and login request/response bodies are not stripped. |
| Personal communications             | **Yes** | Only while recording, sent only to `127.0.0.1:47823`. Tape does not access mail or messaging APIs, but HTTP bodies and console/page data on webmail or chat apps recorded by the user are captured locally.                                                                                                                                                                                                                                                                 |
| Location                            | **Yes** | Only while recording, sent only to `127.0.0.1:47823`. Tape does not read browser geolocation APIs, but HTTP bodies or URLs on a recorded page can contain location or IP data.                                                                                                                                                                                                                                                                                              |
| Web history                         | **Yes** | Only while recording, sent only to `127.0.0.1:47823`. Captures visited page URLs (`webNavigation`), tab URLs, and requested resource URLs.                                                                                                                                                                                                                                                                                                                                  |
| User activity                       | **Yes** | Only while recording, sent only to `127.0.0.1:47823`. Monitors network requests (`webRequest` + fetch/XHR hooks), clicks (CSS selector, label, coordinates), and form input changes.                                                                                                                                                                                                                                                                                        |
| Website content                     | **Yes** | Only while recording, sent only to `127.0.0.1:47823`. Captures text fetch/XHR request and response bodies (up to 200 KB), console logs and stack traces, and clicked element labels.                                                                                                                                                                                                                                                                                        |

> Make sure `PRIVACY.md` (from #24) matches these disclosures and states that all captured browser data stays local to `127.0.0.1:47823` during active recordings only and is never sent to third-party servers. If reviewers request an in-extension first-run disclosure/consent prompt before browser capture, add it in a follow-up PR and re-upload.

### Limited Use certifications

Check all three certification boxes:

- [x] I do not sell or transfer user data to third parties, outside of the approved use cases.
- [x] I do not use or transfer user data for purposes that are unrelated to my item's single purpose.
- [x] I do not use or transfer user data to determine creditworthiness or for lending purposes.

### Privacy policy URL

```text
https://github.com/hubertbodek/tape/blob/main/PRIVACY.md
```

## 5. Distribution tab

- **Visibility**: `Unlisted` (anyone with the direct store URL can install it; it does not appear in Chrome Web Store search or category browsing). Unlisted items go through the same review as Public items; expect a longer review window because of `<all_urls>`, `webRequest`, and `scripting`.
- **Geographic distribution**: `All regions`
- **Pricing**: `Free`

## 6. Test instructions tab

Replace `<STORE_ID>` with the 32-character item ID assigned in section 2, and `<RELEASE_DMG_URL>` with a direct download link to a Tape release build that already includes `CHROME_WEB_STORE_ID = "<STORE_ID>"` (the from-source daemon command works on any OS with Node 22.18+, not only macOS):

```text
Tape Capture is an open-source companion extension for the Tape macOS desktop app (https://github.com/hubertbodek/tape). No login or account is required.

1. Idle state (without Tape running): click the Tape Capture icon. The popup shows "Tape is not running"; nothing is sent anywhere (there is no daemon to send to).
2. Start the local Tape daemon (either option):
   - macOS app: install the Tape.app build that pins this store ID (<RELEASE_DMG_URL>) and open it.
   - macOS / Linux from source (Node 22.18+, POSIX shell):
     git clone https://github.com/hubertbodek/tape && cd tape && bun install && bun run build && TAPE_CHROME_WEB_STORE_ID=<STORE_ID> bun run daemon
3. Within 30 seconds (or immediately on opening the popup), the popup shows "Connected to Tape on this Mac".
4. Start a recording:
   - In Tape.app: press Control+Option+Command+R (or click Start Recording in the menu bar).
   - Daemon-only: curl -s -X POST http://127.0.0.1:47823/api/recordings -H 'content-type: application/json' -d '{}' (note the returned "id").
5. Open any web page, click an element, run console.log("tape test") or fetch("/") in DevTools, and click the Tape Capture icon: the badge reads REC and the popup's live Requests / Console / Clicks counters increment.
6. Stop the recording:
   - In Tape.app: press Control+Option+Command+R and open the copied http://localhost:47823/r/<id> link.
   - Daemon-only: curl -s -X POST http://127.0.0.1:47823/api/recordings/<id>/stop -H 'content-type: application/json' -d '{}'
     Then inspect the stored browser events directly: curl -s http://127.0.0.1:47823/api/recordings/<id>/events
     (Note: without Tape.app recording screen video, the recording's meta status becomes "failed: video.mp4 is missing", which is expected; the browser events at /events are still stored and returned.)

Full unminified source code is in apps/extension/ at https://github.com/hubertbodek/tape.
```

## 7. Checklist to wire the store ID into Tape

Do steps 1–2 **right after draft upload** (before clicking **Submit for review** if shipping a reviewer build), and steps 3–4 once review approves the unlisted listing:

1. **Edit one constant** in `apps/daemon/src/core/extension.ts`:
   ```ts
   export const CHROME_WEB_STORE_ID: string | null = "<32-char-store-id>";
   ```
   That single edit updates both:
   - `EXTENSION_IDS` (re-exported by `apps/daemon/src/daemon/server.ts`), allowing the store extension's `chrome-extension://<id>` origin on `/ext` and state-changing HTTP routes alongside the unpacked dev ID.
   - `resolveChromeWebStoreId()` / `chromeWebStoreUrl()` (returned as `extension.storeUrl` on `GET /api/setup`), switching Step 3 in `apps/ui/src/views/Setup.tsx` from Load unpacked instructions to **Install from Chrome Web Store** + **Copy link**, with unpacked loading tucked under **Developer or offline install (Load unpacked)**.
2. **Test before cutting a release** (optional): run any existing daemon with `TAPE_CHROME_WEB_STORE_ID=<32-char-store-id>` to verify origin allowlisting and the Setup UI store link.
3. **Update user docs**: add the store URL (`https://chromewebstore.google.com/detail/tape-capture/<id>`) to the user-facing install section in `README.md` (after #24 lands).
4. **Verify after store approval**:
   - Install from the unlisted store link in Chrome, Helium, Arc, and Brave against a release `Tape.app` build.
   - Confirm the popup reads "Connected to Tape on this Mac", record a page, and verify events appear in the viewer.
   - Open the extension's service worker console in `chrome://extensions` and verify `chrome.runtime.getManifest().update_url` is set (confirming `IS_STORE_INSTALL === true` on a real store install).
   - Close #22.

## 8. Coexistence: unpacked copy vs Chrome Web Store copy

- **Separate IDs, both trusted**: `apps/extension/manifest.json` keeps its pinned `"key"` so unpacked loads always get `eadginnlmnbjmbijlfekmiejefbhecfa` (the dev path from #12). The store build strips `"key"` and gets its own Chrome Web Store ID. `EXTENSION_IDS` allows both.
- **No self-reload in store installs**: `reloadIfStale` in `apps/extension/sw.js` exists only for unpacked copies stamped with `version.json` by `tape:use` or the release daemon. Store-installed copies skip it in two independent ways:
  1. `sw.js` checks `Boolean(chrome.runtime.getManifest().update_url)` (`IS_STORE_INSTALL`) and never fetches `version.json` or calls `chrome.runtime.reload()`.
  2. `scripts/pack-extension.mts` excludes `version.json` from the upload zip.
- **App-bundled copy stays as fallback**: Release `Tape.app` builds still ship `Contents/Resources/extension` and sync it to `~/Library/Application Support/Tape/extension`. That keeps unpacked loading working before #22 is published, lets existing phase-1 testers keep receiving updates until they switch, and provides an offline/developer fallback in Setup.
- **Independent update cadence**: Store installs update through the browser rather than with `Tape.app`. Whenever `apps/extension/` changes, bump `"version"` in `apps/extension/manifest.json`, re-run `bun run extension:pack`, and upload the new zip to the Developer Dashboard. Keep the `/ext` WebSocket protocol backward compatible with the last published store version so older store copies keep working during rollout.
- **Upgrading from unpacked to store**: Remove the unpacked copy in `chrome://extensions` when installing the Chrome Web Store copy in the same browser profile (and reload open tabs). Leaving both enabled causes both service workers to connect and record `webRequest` and `webNavigation` events twice.
