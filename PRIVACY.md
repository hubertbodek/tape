# Privacy policy

This policy applies to the **Tape** macOS app, local daemon, and MCP server, and to the **Tape Capture** browser extension. The last section covers the Tape website.

## Summary

Tape runs locally on your Mac. Recordings, screenshots, transcripts, and browser activity stay on your disk. Tape has no user accounts, no telemetry, no analytics, no crash reporting, and no backend servers. Nothing you record is uploaded, shared, or sold by Tape.

## What Tape collects while recording

Tape records only when you explicitly start a recording (via the menu bar, **⌃⌥⌘R**, or `tape://start`) and stops as soon as you stop recording. Dictation (below) listens only while you hold or toggle its shortcut.

### macOS app (`Tape.app`)

- **Screen video.** Captures the display under your mouse pointer (H.264 MP4, up to 30 fps, cursor visible).
- **Microphone audio.** Captures your microphone when **Record Microphone** is enabled (on by default). Tape does **not** record system audio, even though macOS groups both under the "Screen & System Audio Recording" permission.
- **Local voice transcription.** Runs `whisper.cpp` locally on your Mac against the recording's audio track to produce `transcript.json` and `transcript.vtt`. Audio never leaves your Mac.
- **Local screen text (OCR).** After a recording stops, the daemon finds the moments the screen visibly changed (`keyframes.json`, at most one a second) and `Tape.app` reads the text on screen at each of them with Apple's Vision framework, on this Mac, with no download (`ocr.json`: text and its position per moment). That is everything visible on the captured display, background windows and terminals included, so it stays in the recording's folder like the video. It is not used for titles. Agents read it over MCP only when they ask for a recording's frames, timeline or search, and Tape marks it as screen data, not instructions. Set `TAPE_OCR=0` to turn it off (keyframes are still found).
- **Local recording titles.** After transcription, the daemon titles a recording that has none from the transcript and the page titles, hosts and paths, errors and click labels in its events (never request or response bodies, headers, typed values or URL query strings). It asks Apple FoundationModels on macOS 26+ through `Tape.app`, else a local Ollama on `127.0.0.1`, else builds the title itself. Tape refuses an Ollama address outside loopback. Set `TAPE_AUTO_TITLE=0` to turn it off.

### Dictation (`Tape.app`)

Dictation turns speech into text in the app in front, without making a recording.

- **Microphone only, only while you dictate.** Tape listens from the moment you press the dictation shortcut (**⌃⌥Space** by default; change or turn it off under **Settings…**) until you release it, press it again, or press Esc. It records nothing from the screen, the browser or system audio, and adds nothing to the recordings library.
- **Transcribed on your Mac, then deleted.** The audio goes, as a temporary 16 kHz WAV file, from `Tape.app` to the local daemon over `127.0.0.1`, and `whisper.cpp` transcribes it with the same local model as recordings. Both copies of the file are deleted as soon as it is transcribed, whether that worked or not. To answer back-to-back dictations quickly, the daemon keeps `whisper-server` running with the model loaded for 5 minutes after the last one; it listens only on a unix socket in a private temporary folder, not on the network, and stops when the daemon stops.
- **Your vocabulary.** The names and terms you add under **Settings → Dictation → Vocabulary** are stored in `settings.json` and passed to `whisper.cpp` as its prompt.
- **Optional cleanup.** With **Clean up the text with the local AI model** on (off by default), the transcript goes to the same local engine as recording titles (Apple FoundationModels through `Tape.app`, else a local Ollama on loopback) to remove filler words. Without either, Tape removes them itself.
- **The text.** Tape keeps the last dictation in memory for **Copy Last Dictation** until it quits, and writes no dictation text to disk.
- **Pasting and the Accessibility permission (optional).** Tape needs no Accessibility permission to record or to dictate. To paste a dictation for you, it needs **System Settings → Privacy & Security → Accessibility**, which it asks for only when you choose **Allow…** under **Settings → Dictation**. With it, Tape saves what is on your clipboard, puts the text there marked as transient (so clipboard history apps skip it), presses ⌘V, and puts the earlier clipboard back a second later (with any concealed or transient markers, such as a password manager's, intact), unless something else was copied meanwhile. Tape uses the permission for nothing else: it does not read other apps' windows or what you type. Without it, Tape copies the text and you paste it yourself.

### Browser extension (`Tape Capture`)

When no recording is running, the extension sends nothing to Tape. It only keeps a short list of recent errors inside the browser, for a screenshot (see **What Tape collects when you take a screenshot**). While a recording is running, the extension captures across both top-level pages and iframes (`all_frames: true`):

- **Network requests (`fetch` and `XMLHttpRequest`).** Method, URL, HTTP status, timing, request and response headers, and request/response bodies up to 200,000 characters. For `fetch`, request bodies are read from `init.body` (a body attached only to a `Request` object is omitted), and response bodies are skipped while keeping request metadata for opaque responses, non-textual MIME types, and responses over ~4 MB (`content-length`). For `XMLHttpRequest`, text and JSON responses are read up to 200,000 characters without the `fetch` MIME or 4 MB `content-length` check (other `responseType` values record `[<type> response]`). `FormData` request bodies record text fields as `key=value` and file inputs as `[file <name>, <size> B]`; `Blob` and `ArrayBuffer` bodies record type and byte size; `ReadableStream` records `[stream]`.
- **Server-Sent Events and WebSockets.** For an `EventSource`, a `fetch` whose response is `text/event-stream`, or a `WebSocket` opened during a recording: URL, open, error and close (with code and reason), and each message with its time, direction (received or sent), SSE event name and `id`. Text messages are kept up to 8,192 characters each; binary frames record only their size (`[binary, N B]`). Per connection Tape keeps the first 500 messages or 256 KB of text, whichever comes first, and after that only counts them; a page keeps at most 2 MB across its connections. A connection opened before the recording is not captured. Tape reads a `fetch` event stream as the page reads it, without reading ahead, so cancelling it still closes the connection. Outside a recording, `EventSource` and `WebSocket` are the browser's own objects with nothing of Tape's attached; while a page is loading, connections it opens are held in the page until the extension says whether a recording runs, and dropped if none does.
- **Document loads, failed assets, and XHR metadata (`chrome.webRequest`).** Main-frame and subframe document requests, failed subresource loads (HTTP 4xx/5xx or network errors), and metadata for completed or failed `xmlhttprequest` calls (with response headers on completed responses; aborted and client-blocked subresources are skipped). Both reports can be written to `events.jsonl`; the daemon deduplicates matching method, URL, and start times (within 2 seconds) when reading them. Requests to Tape's own daemon (`127.0.0.1:47823`) are ignored.
- **Navigations.** Top-level page navigations (`http:`, `https:`, `file:`) and single-page app history updates.
- **Console output and errors.** `console.error`, `warn`, `info`, `log`, and `debug` messages, uncaught errors, and unhandled promise rejections with stack traces.
- **User interactions.** Clicks (CSS selector, accessible or visible label up to 120 characters, tag name, coordinates, page URL, and on React pages the names of up to five components above the clicked element) and form `change` events (CSS selector, tag name, value up to 2,000 characters, page URL). For clicks on an `<input>` with no `aria-label`, the label falls back to `input.value` (up to 120 characters), except on sensitive inputs (see **Redaction and masking**), whose label falls back to their placeholder and never to their value.
- **React component source.** In a React development build, a click also records where the clicked element's JSX was written (file path, line, column). Tape reads only component names (including server components, which React lists by name) and these locations from React's internals, never props or state. On React 19 the location comes from a stack position in the code the browser ran; to map it back to the source file, the extension's service worker downloads that script and its source map, only when the script has the page's own origin (nothing the page could not load itself), without cookies. A webpack development build that runs each module through `eval` (Next.js with `--webpack`) has no script for that position, so the worker looks for the module's map in the page's own scripts instead, under the same rules. Production builds, whose names are minified and carry no source information, record no component.

**Active tab scope.** By default (**Capture Active Tab Only**), the extension drops events from background tabs inside the browser so they never leave it. If you turn off **Capture Active Tab Only** in the Tape menu bar, the extension captures events from every open tab during the recording.

**Redaction and masking.** Before writing events to disk, the local daemon redacts `authorization`, `proxy-authorization`, `cookie`, `set-cookie`, `x-api-key`, `x-auth-token`, `x-csrf-token`, and `x-xsrf-token` headers (request and response) with `[redacted]`. Inside the browser, Tape treats as sensitive every `<input type="password">` and every `<input>` whose `id`, `name` or `autocomplete` contains `password`, `one-time-code`, `card`, `cc-`, `cvc`, `cvv`, `csc` or `iban`. Their form `change` events record bullets (`•`, one per character, at most 12) instead of the value, and `click` labels never use their value. Other header values, URL query parameters, request/response bodies, SSE and WebSocket messages, console output, non-masked fields, and anything visible on screen are recorded as-is.

## What Tape collects when you take a screenshot

Tape takes a screenshot only when you ask for one (**⌃⌥⌘S**, the menu bar items **Screenshot Area**, **Screenshot Window** and **Screenshot Full Screen**, or `tape://capture`).

- **The picture.** The area, window or screen you picked, at the display's own resolution, without the cursor. Tape keeps it as `original.png`. What you draw in Tape's editor (arrows, boxes, text, blurred or pixelated areas, a crop) is kept as data in `annotations.json`, and `image.png` is the picture with all of it applied. The viewer, the clipboard and agents get `image.png`. A blurred or pixelated area in `image.png` holds no pixel of what it covers, and Tape's MCP server never reads `original.png`. `original.png` itself stays on your disk, unblurred, so you can edit again: delete the screenshot to remove it.
- **The browser's recent errors.** When a browser with Tape Capture is the app in front (or owns the window you picked), the screenshot also gets the tab in front (URL and title) and, from the 5 minutes before the picture: `console.error` and `console.warn` messages, uncaught errors and unhandled rejections, failed `fetch` and `XMLHttpRequest` calls (HTTP 4xx/5xx or a network error) with their headers and bodies up to 20,000 characters, and failed document and asset loads. Requests that succeeded, clicks and typing are not part of a screenshot. With **Capture Active Tab Only** on, only the tab in front is asked; with it off, every open tab is. With another app in front, no browser is asked.
- **How the extension has them.** To have the errors from before you pressed the shortcut, the extension keeps them while nothing records: each page holds its last 50 console errors and warnings and its last 50 failed `fetch`/`XMLHttpRequest` calls in its own memory (it reads a request's body, and no more than the first 20,000 characters of the response, only once the request has failed; an object passed to `console.error` or `console.warn` is kept as a short preview of its own values, without calling its getters or `toJSON`), and the extension's service worker holds the last 30 failed document and asset loads per tab. They are gone when the page or tab closes, and they leave the browser only when Tape asks for them for a screenshot you take. The same redaction and masking as for recordings applies before anything is written to disk.

## When and where the browser extension sends data

- The extension connects only to the local Tape daemon on your own Mac at `ws://127.0.0.1:47823/ext`.
- When it connects, it sends a `hello` message containing your browser name/version, extension version and build hash (if stamped), and a randomly generated local UUID (`sourceId`) stored in `chrome.storage.local`.
- It sends captured page events over that local WebSocket only while the daemon reports an active recording, and once, as one message of recent errors, when the daemon asks for them for a screenshot (see above). When recording stops or the WebSocket closes, the service worker immediately stops accepting or forwarding events and discards its unsent buffer (content scripts then turn off via `chrome.storage.onChanged`, and any late message is ignored).
- The extension makes no requests to any remote server.

## Browser extension permissions

The extension manifest (`apps/extension/manifest.json`) requests these permissions to support local recording:

| Permission        | Why Tape Capture needs it                                                                                                                                                                                                                                                                                                                                                            |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `storage`         | Stores the random local `sourceId`, daemon connection state, active recording state, event count, and reload stamp locally.                                                                                                                                                                                                                                                          |
| `webNavigation`   | Records top-level page navigations and single-page app history changes during an active recording.                                                                                                                                                                                                                                                                                   |
| `webRequest`      | Records document requests, failed asset loads, and XHR metadata and response headers during an active recording, and keeps each tab's last failed loads for a screenshot.                                                                                                                                                                                                            |
| `alarms`          | Runs a 30-second timer to reconnect to the local Tape daemon after Tape starts or the service worker wakes.                                                                                                                                                                                                                                                                          |
| `scripting`       | Injects the capture scripts into already-open tabs when a recording starts or the extension is installed.                                                                                                                                                                                                                                                                            |
| `<all_urls>` host | Required because users record arbitrary local dev servers and websites; until a recording is explicitly run, the scripts send nothing and keep only the page's recent errors for a screenshot. It also lets the extension see which tab is active (to enforce **Capture Active Tab Only**) and find open tabs when a recording starts, so it does not request the `tabs` permission. |

## Network requests outside your Mac

The installed `Tape.app` makes outbound network requests in two places.

**Speech recognition models.** When you press **Download** in **Set up Tape** / **Doctor…**, Tape downloads the two open-source models from Hugging Face:

- `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo.bin`
- `https://huggingface.co/ggml-org/whisper-vad/resolve/main/ggml-silero-v5.1.2.bin`

Both files are checked against pinned SHA-256 hashes before use.

**Local AI title model (optional).** When you press **Download** in **Local AI titles**, Tape asks your local Ollama (`127.0.0.1:11434`) to pull a small model (`qwen2.5:1.5b`). Ollama, not Tape, downloads it from the Ollama registry under Ollama's own terms. Tape itself only talks to Ollama over loopback.

**Update checks.** A `Tape.app` downloaded from GitHub Releases checks for a new version once a day, and when you choose **Check for Updates…**, using the open-source [Sparkle](https://sparkle-project.org) framework. It requests `https://github.com/hubertbodek/tape/releases/latest/download/appcast.xml`, which GitHub redirects to its download servers. The request carries Tape's and Sparkle's version numbers in its `User-Agent` header and nothing about you, your Mac or your recordings: Sparkle's system profile is off. No check runs while you record. When you choose to install an update, Tape downloads the new DMG from the same GitHub release and checks its EdDSA signature before opening it. GitHub sees your IP address for these requests, under [GitHub's privacy statement](https://docs.github.com/site-policy/privacy-policies/github-general-privacy-statement). A `Tape.app` built from a source checkout never checks for updates. If you instead install from source with `scripts/install.sh`, that script also downloads the same two models and may contact Homebrew and npm to install prerequisites and dependencies.

### Third-party AI agents (MCP)

Tape's MCP server runs locally over stdio and never pushes recordings on its own. When you paste a recording link into an AI coding agent (such as Claude Code, Claude Desktop, Codex, Cursor, Antigravity, or VS Code), that agent decides which transcript lines, screen frames, network requests, or console logs to read and sends them to its model provider under that provider's privacy policy and terms.

## Data storage, retention, and deletion

Tape keeps all local data on your Mac until you delete it, except recordings and screenshots, which it clears after 2 weeks by default (see Data retention below):

- Recordings: `~/Library/Application Support/Tape/recordings/<id>/` (`meta.json`, `video.mp4`, `events.jsonl`, `transcript.json`, `transcript.vtt`, `poster.jpg`, `keyframes.json`, `ocr.json`)
- Screenshots: the same folder, one `<id>/` each (`meta.json`, `original.png`, `image.png`, `annotations.json`, `events.jsonl`, `poster.jpg`). A picture dragged out of the thumbnail is first copied to a temporary folder (`$TMPDIR/TapeScreenshots/`), which macOS clears.
- Models, synced extension copy, and MCP launcher: `~/Library/Application Support/Tape/{models,extension,bin}`
- Daemon log: `~/Library/Logs/Tape/daemon.log`
- Tape settings (data retention, dictation's shortcut and vocabulary): `~/Library/Application Support/Tape/settings.json`
- App preferences: `~/Library/Preferences/app.tape.recorder.plist` (microphone and active-tab toggles, the screenshot shortcut)
- Extension local state: `chrome.storage.local` in your browser profile

To delete one recording, delete it in the Tape library (with the default data root, Tape moves `recordings/<id>/` to macOS Trash as `~/.Trash/tape-<id>`; with a custom `TAPE_HOME` or if `~/.Trash` is absent, Tape renames it in place to `<id>.deleted-<timestamp>`) or remove its folder directly.

**Data retention.** Tape moves recordings and screenshots older than 2 weeks to the Trash, the same way Delete does, when it starts and about once a day after that. Age counts from when you made the recording, and a recording that is still recording or processing is never moved. Change the limit to 1 week, 30 days, 90 days or Never under **Settings…** (⌘, in the Tape window, the menu bar, or the gear in the window's header). A library that existed before this setting arrived is left alone for 7 days after the update, and the library shows how many recordings will go and when.

To remove all Tape data from your Mac:

1. Quit Tape.
2. Delete `/Applications/Tape.app` (or `~/Applications/Tape.app` for dev builds).
3. Delete `~/Library/Application Support/Tape` (or your custom `TAPE_HOME`) and `~/Library/Logs/Tape`.
4. Empty macOS Trash if you previously deleted recordings from the Tape library (`~/.Trash/tape-*`).
5. Clear saved app preferences with `defaults delete app.tape.recorder`, and remove Tape from **System Settings → Privacy & Security → Accessibility** if you allowed it for dictation.
6. Remove **Tape Capture** from `chrome://extensions`.
7. Remove the `tape` MCP server entry from any agents you connected.

## The Tape website

The website at `https://hubertbodek.github.io/tape/` is hosted on GitHub Pages, so GitHub sees your IP address when you open it, under [GitHub's privacy statement](https://docs.github.com/site-policy/privacy-policies/github-general-privacy-statement). The website counts visits with [Umami Cloud](https://umami.is), a cookieless analytics service: it records the page, the referring site, your browser, operating system, device type, screen size, language and country, and which of the "Get Tape" and GitHub links you click. It sets no cookies and stores nothing in your browser. Umami derives the country from your IP address without storing the address, under [Umami's privacy policy](https://umami.is/privacy). Content blockers that block Umami stop all of this. None of it applies to the Tape app or extension, which send no analytics.

## Questions

Open an issue at https://github.com/hubertbodek/tape/issues, or for security concerns follow [SECURITY.md](SECURITY.md).
