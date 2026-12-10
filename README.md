<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/tape-logo-dark.png" />
    <img alt="Tape" src="assets/brand/tape-logo-light.png" width="200" />
  </picture>
</h1>

Record your screen while you talk. Tape saves the video, transcribes your voice on this Mac, and captures the browser's network requests and console alongside. You hand an agent a `tape://` ref; it reads everything over MCP.

**[hubertbodek.github.io/tape](https://hubertbodek.github.io/tape/)** · [Download](https://github.com/hubertbodek/tape/releases)

```
macOS app (Swift)        ──HTTP──▶  daemon (Node, :47823)  ◀──WebSocket──  browser extension (MV3)
 menu bar, hotkey,                   stores recordings,                     fetch/XHR with bodies,
 ScreenCaptureKit + mic              whisper.cpp, ffmpeg,                   console, clicks, typing
 → video.mp4                         serves the UI (React)
 window: WKWebView ──── shows ───────────────┘
                                         │
                                         ▼
                      ~/Library/Application Support/Tape/recordings/<id>/
                      meta.json · video.mp4 · events.jsonl · transcript.json/.vtt · poster.jpg · keyframes.json · ocr.json
                      (a screenshot: meta.json · original.png · image.png · annotations.json · events.jsonl)
                                         ▲
                                  MCP server (stdio) ── agents
```

## Install

Requires macOS 15 or newer on Apple silicon.

1. Download `Tape-<version>.dmg` from [Releases](https://github.com/hubertbodek/tape/releases) (or [install from source](#install-from-source) if no release is published yet). To verify a DMG, download `SHA256SUMS` next to it and run `shasum -a 256 --ignore-missing -c SHA256SUMS` in that folder; it must print `Tape-<version>.dmg: OK`.
2. Open the DMG and drag **Tape** onto **Applications**.
3. Open Tape from Applications. Tape is signed with a self-signed certificate, not an Apple Developer ID yet, so macOS stops it with `"Tape" Not Opened`. Press **Done**.
   <!-- Screenshot to add (needs a real Gatekeeper prompt): the "Tape" Not Opened dialog. -->
4. Open **System Settings → Privacy & Security**, scroll to **Security**, and press **Open Anyway** next to `"Tape" was blocked to protect your Mac`.
   <!-- Screenshot to add (needs a real Gatekeeper prompt): Privacy & Security with the Open Anyway button. -->
5. macOS asks once more: confirm opening Tape and enter your password or use Touch ID. Tape appears in the menu bar.
   <!-- Screenshot to add (needs a real Gatekeeper prompt): the confirmation dialog. -->

Instead of steps 3 to 5, in Terminal: `xattr -dr com.apple.quarantine /Applications/Tape.app`, then open Tape.

### First-run setup

Tape opens on **Set up Tape** on first launch, and whenever a permission, the transcription model, or a tool is missing. `ffmpeg`, `ffprobe`, and `whisper.cpp` come inside `Tape.app`; nothing else needs installing.

1. **Transcription model.** Press **Download** to fetch Whisper `large-v3-turbo` (~1.6 GB) and Silero VAD (~885 KB) into `~/Library/Application Support/Tape/models/`. Downloads resume after an interruption and check SHA-256 before use. Recording works without the model; transcripts appear once it finishes downloading.
2. **Microphone and screen recording.** Grant **Microphone** and **Screen & System Audio Recording** using the buttons in Setup, then quit and reopen Tape. Tape records your microphone and display, not system audio.
3. **Browser extension.** There is no Chrome Web Store listing yet, so load the unpacked copy Tape keeps in sync at `~/Library/Application Support/Tape/extension`:
   - Open `chrome://extensions` in Chrome, Helium, Arc, Brave, or another Chromium browser.
   - Turn on **Developer mode**, press **Load unpacked**, and pick `~/Library/Application Support/Tape/extension` (press ⌘⇧G in the file dialog to paste the path).
   - Setup turns done as soon as the extension connects. If the popup stays disconnected after an update, remove the extension and load it unpacked again.
4. **Connect an agent.** Press **Connect agent…** (or menu bar → **Connect Agent…**, or `open tape://connect`). Pick Claude Code, Claude Desktop, Codex, Cursor, Antigravity, or VS Code and press **Add**, or copy the manual command/JSON for another agent.

To check setup later, open menu bar → **Doctor…** (`tape://doctor`, or `http://localhost:47823/doctor`).

### Updating

Quit Tape, drag the new version onto Applications and replace the old one, then allow it once more with **Open Anyway**. Every release is signed with the same certificate, so Microphone and Screen Recording permissions stay. Changes are in [CHANGELOG.md](CHANGELOG.md).

### Install from source

If you prefer to build and run from a checkout (requires Xcode Command Line Tools with Swift 6+, Node.js 22.18+, and Homebrew):

```sh
git clone https://github.com/hubertbodek/tape.git && cd tape && ./scripts/install.sh
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for manual setup, worktrees, and development commands.

## Recording

- Press **⌃⌥⌘R**, click the menu bar icon, or run `open tape://start` / `open tape://stop`. `tape://library`, `tape://connect`, `tape://setup`, `tape://doctor`, and `tape://settings` open those views in the Tape window; `tape://<number>` (or `tape://42/@0:09`, `tape://42#12`, `tape://latest`) opens a recording directly in Tape at that moment or event.
- Tape records the display under the mouse pointer and your microphone (toggle **Record Microphone** in the menu bar).
- **Capture Active Tab Only** is on by default: network requests, console logs, clicks, and typing come only from the browser tab in front, following you when you switch tabs. Background tabs' events never leave the browser. Turn it off in the menu bar to capture every open tab.
- When you stop, Tape copies the recording's ref (`tape://42`) to your clipboard. Once the recording has its title, Tape swaps in a ref that carries it (`tape://42/coupon-returns-422`) if the clipboard still holds the ref, so the agent's chat gets a real title. Paste it to your agent on its own (your spoken voiceover acts as the prompt) or inline in a message. In the viewer, press **⇧C** to copy a moment (`tape://42/@0:09`), click copy on any event (`tape://42#12`), or drag a recording card or event straight into your agent.
- **Open Library** (⌘L in the menu) opens the Tape window. Recent recordings in the menu open there too (⌥-click copies the ref). The same library is available at `http://localhost:47823` in any browser.
- Recordings older than 2 weeks go to the Trash, checked when Tape starts and about once a day. Choose 1 week, 30 days, 90 days or Never under **Settings…** (⌘, or the gear in the window's header, `tape://settings`). A recording that is still recording or processing is never moved.

## Dictation

- Hold **⌃⌥Space**, speak, and let go: Tape types what you said into the app in front, transcribed on your Mac with the same Whisper model. A quick tap keeps listening until you press it again; Esc cancels. Nothing is added to the library, and the audio is deleted once transcribed.
- Pasting needs the optional Accessibility permission (**Settings… → Dictation → Allow…**); without it Tape copies the text and you press ⌘V. Tape puts your clipboard back after pasting.
- Under **Settings…** choose the shortcut, hold-to-talk or press-to-toggle, a vocabulary of names and jargon for Whisper, and an optional cleanup by the local AI model that titles recordings. **Copy Last Dictation** in the menu bar copies the last one again.

## Screenshots

- Press **⌃⌥⌘S** (or menu bar → **Screenshot Area**) and drag over the part of the screen that shows the problem. Space switches to picking a window, Esc cancels. **Screenshot Window** and **Screenshot Full Screen** are in the menu bar, and `open tape://capture`, `tape://capture/window` and `tape://capture/screen` do the same from a script. Change the shortcut under **Settings…** → **Screenshots**.
- The picture appears as a thumbnail in the corner of the screen: **Copy** it, **Copy Ref** (`tape://43`) for an agent, drag it into another app, or click it to **Edit**.
- The editor draws arrows, rectangles and text, blurs or pixelates what must stay private, and crops, with undo and redo. **Done** (⌘↩) saves. Tape keeps the original and your annotations separately, so you can edit again; the clipboard, the viewer and agents get the annotated picture, and never the original under a blur.
- When a browser with Tape Capture is in front, the screenshot comes with that tab's URL and its console errors and failed requests from the minutes before, so "it's broken" arrives with the 500 that broke it.
- A screenshot is an item in the library like a recording: it has a `tape://` ref, the library filters by kind, and the same retention applies.

## Connecting an agent and MCP tools

Agents run Tape's MCP server over stdio through a stable launcher script:

```sh
/bin/sh ~/Library/Application\ Support/Tape/bin/tape-mcp
```

Tape rewrites that launcher on every start to point at the running `Tape.app`, so moving or updating the app does not require re-registering your agents. **Connect Agent…** registers it for Claude Code, Claude Desktop, Codex, Cursor, Antigravity, and VS Code, and shows the manual command or JSON for each (for example, `claude mcp add -s user tape -- /bin/sh '/Users/<you>/Library/Application Support/Tape/bin/tape-mcp'`).

| Tool              | What it returns                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `get_recording`   | Start here. Accepts `tape://42`, `tape://42/slug`, `tape://42/@0:09`, `tape://42/@0:09-0:18`, `tape://42#12`, `tape://latest`, or a recording id. Waits briefly if transcription is still finishing, expands any focused event or moment, and returns one merged timeline as `[M:SS #index]`. For a screenshot: the annotated picture with its page, console errors and failed requests.                                                                                                           |
| `get_frames`      | JPEG frames: `overview` grid, `at` timestamps, `window` (inherits `@time`, `@from-to`, or `#index` anchors from the ref), or `changes`: only the frames where the screen visibly changed, each with its on-screen text. `size` is `small`, `medium`, `large`, or `full`; `region` crops into part of the screen. Read-only, so agents can call it in plan mode.                                                                                                                                    |
| `save_frames`     | Writes the frames at the `at` timestamps as JPEG files into the `saveTo` directory and returns their paths. Same `size` and `region` as `get_frames`. The only tool that writes.                                                                                                                                                                                                                                                                                                                   |
| `get_transcript`  | Local voiceover transcript as WebVTT, plain text, or JSON segments.                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `get_network`     | Network requests (inherits `#index` / `@time` anchors from the ref). Text output includes bodies for failed requests and `index` queries (trimmed to 4,096 characters) and adds headers with `headers: true`; `format: "json"` returns all stored fields. Filters: `statusCode`, `method`, `host`, `contentType`, `index`, `fromMs`/`toMs`. Server-Sent Events streams and WebSockets are one event per connection; `index` or a `fromMs`/`toMs` window lists their messages (↓ received, ↑ sent). |
| `get_console`     | Console output (`error`, `warn`, `info`, `log`, `debug`), uncaught errors, and unhandled rejections with stack traces.                                                                                                                                                                                                                                                                                                                                                                             |
| `get_events`      | All captured events in time order, including clicks with CSS selectors (plus the React component stack and source file in development builds) and typed changes.                                                                                                                                                                                                                                                                                                                                   |
| `list_recordings` | Recent recordings and screenshots with durations, status, and `tape://` refs. Pass `query` to search titles, transcripts, URLs, console errors, clicks, typed text, and the text on screen, and `kind` to list only recordings or only screenshots.                                                                                                                                                                                                                                                |

Tape also exposes recordings as MCP resources at `tape://latest` and `tape://{+ref}`.

## Data, privacy, and security

Everything Tape records stays on your Mac under `~/Library/Application Support/Tape/recordings/<id>/`. Transcription runs locally with `whisper.cpp`, on-screen text is read locally with Apple Vision (no download), and recording titles are generated locally after transcription: Apple FoundationModels on macOS 26+, else a model in a local Ollama on `127.0.0.1` if one runs, else the first spoken sentence or the active tab (set one up from **Local AI titles** in the library or in Setup). Tape has no accounts, no analytics, and no remote servers; the only outbound requests Tape makes are downloading the two pinned speech models from Hugging Face during setup.

- The local daemon listens on `127.0.0.1` only (`:47823`), rejects unexpected `Host` headers and cross-site write origins, and rejects WebSocket connections from any browser `Origin` other than Tape's pinned extension ID.
- The extension sends nothing until a recording starts or you take a screenshot. For screenshots it keeps each page's last console errors and failed requests in the browser's memory, and hands them over only when you take one.
- Auth and cookie headers (`authorization`, `proxy-authorization`, `cookie`, `set-cookie`, `x-api-key`, `x-auth-token`, `x-csrf-token`, `x-xsrf-token`) are redacted before writing to disk. Password and payment (`card`, `cvc`, `cvv`, `iban`) `<input>` `change` events are masked in the browser (note: clicking an `<input>` without an `aria-label` currently records its value as the click label; see [SECURITY.md](SECURITY.md)).

Read [PRIVACY.md](PRIVACY.md) for the full list of captured data, extension permissions, and deletion steps, and [SECURITY.md](SECURITY.md) for the security model and what is not redacted.

## Bugs and security reports

- **Check setup first.** Open menu bar → **Doctor…** (`http://localhost:47823/doctor`) to see missing models, permissions, extension status, and tool paths.
- **Report a bug.** Open menu bar → **Copy Diagnostics** (or press **Copy diagnostics** on the **Doctor…** page), review the copied block, and paste it into a [bug report on GitHub](https://github.com/hubertbodek/tape/issues/new/choose). Copy Diagnostics strips tokens, email addresses, and your username from the daemon log tail; do not paste raw `~/Library/Logs/Tape/daemon.log` into public issues.
- **Report a security vulnerability.** Do not open a public issue. Follow [SECURITY.md](SECURITY.md) to report it privately through GitHub Private Vulnerability Reporting.

## Contributing and license

- Development setup, worktrees, and verification rules are in [CONTRIBUTING.md](CONTRIBUTING.md).
- Participation is governed by [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
- Tape is licensed under the MIT License; see [LICENSE](LICENSE).
- Licenses and notices for bundled binaries (Node.js, FFmpeg, whisper.cpp), speech models, and npm dependencies are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
