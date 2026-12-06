<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/tape-logo-dark.png" />
    <img alt="Tape" src="assets/brand/tape-logo-light.png" width="200" />
  </picture>
</h1>

Record your screen while you talk. Tape saves the video, transcribes your voice on this Mac, and captures the browser's network requests and console alongside. You hand an agent the link; it reads everything over MCP.

```
macOS app (Swift)        ──HTTP──▶  daemon (Node, :47823)  ◀──WebSocket──  browser extension (MV3)
 menu bar, hotkey,                   stores recordings,                     fetch/XHR with bodies,
 ScreenCaptureKit + mic              whisper.cpp, ffmpeg,                   console, clicks, typing
 → video.mp4                         serves the UI (React)
 window: WKWebView ──── shows ───────────────┘
                                         │
                                         ▼
                      ~/Library/Application Support/Tape/recordings/<id>/
                      meta.json · video.mp4 · events.jsonl · transcript.json/.vtt · poster.jpg
                                         ▲
                                  MCP server (stdio) ── agents
```

## Install

Requires macOS 15 or newer on Apple silicon.

1. Download `Tape-<version>.dmg` from [Releases](https://github.com/hubertbodek/tape/releases/latest). To check it, download `SHA256SUMS` next to it and run `shasum -a 256 --ignore-missing -c SHA256SUMS` in that folder; it must print `Tape-<version>.dmg: OK`.
2. Open the DMG and drag **Tape** onto **Applications**.
3. Open Tape from Applications. Tape is signed with its own certificate, not an Apple Developer ID, so macOS stops it with "“Tape” Not Opened". Press **Done**.
   <!-- Screenshot to add (needs a real Gatekeeper prompt): the "“Tape” Not Opened" dialog. -->
4. Open **System Settings → Privacy & Security**, scroll to **Security**, and press **Open Anyway** next to "“Tape” was blocked to protect your Mac".
   <!-- Screenshot to add (needs a real Gatekeeper prompt): Privacy & Security with the Open Anyway button. -->
5. macOS asks once more: confirm opening Tape and enter your password or use Touch ID. Tape appears in the menu bar.
   <!-- Screenshot to add (needs a real Gatekeeper prompt): the confirmation dialog. -->

Instead of steps 3–5, in Terminal: `xattr -dr com.apple.quarantine /Applications/Tape.app`, then open Tape.

Tape then opens on **Set up Tape**: press **Download** under **Transcription model** (recording works without it; transcripts wait for it). The same screen shows the Microphone and Screen & System Audio Recording permissions with buttons to System Settings, the extension folder to load (`~/Library/Application Support/Tape/extension`) and **Connect Agent…**. ffmpeg and whisper.cpp come inside the app; nothing else needs installing.

**Updating**: quit Tape, drag the new version onto Applications and replace the old one, then allow it once more with **Open Anyway**. Every release is signed with the same certificate, so the Microphone and Screen Recording permissions stay. Changes are in [CHANGELOG.md](CHANGELOG.md).

## Repository

An npm workspaces monorepo run with [Turborepo](https://turborepo.com).

| Path             | What it is                                                                                                                                                                                                                                                       |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/macos`     | Swift: menu bar, hotkey, ScreenCaptureKit and microphone, and the Tape window (a WKWebView showing `apps/ui`).                                                                                                                                                   |
| `apps/daemon`    | Node: recording store, whisper.cpp and ffmpeg processing, HTTP API, MCP server. Serves the built UI.                                                                                                                                                             |
| `apps/ui`        | React + Vite with Tailwind and shadcn/ui on UI SDK (preset `b3XobElBXE`, `components.json`): the library and the recording viewer. The same build runs in the Tape window and in the browser. Add components with `npx shadcn@latest add <name>` from `apps/ui`. |
| `apps/extension` | Chromium MV3 extension, loaded unpacked. No build step.                                                                                                                                                                                                          |
| `assets/brand`   | The mark and logo. `swift assets/brand/render-icons.swift` renders the app icon and the extension icons from the mark's geometry.                                                                                                                                |

Nothing leaves the machine: transcription is whisper.cpp with `large-v3-turbo`, frames come from ffmpeg.

## Setup

Requires macOS 15 or newer on Apple silicon, Xcode Command Line Tools (Swift 6+), Node.js 22.18+, and Homebrew.

```sh
git clone https://github.com/hubertbodek/tape.git && cd tape && ./scripts/install.sh
```

Or run the steps by hand:

```sh
brew install whisper-cpp ffmpeg
mkdir -p ~/Library/Application\ Support/Tape/models
curl -L -o ~/Library/Application\ Support/Tape/models/ggml-large-v3-turbo.bin \
  https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-large-v3-turbo.bin
# optional, recommended: voice activity detection for accurate voiceover timestamps
curl -L -o ~/Library/Application\ Support/Tape/models/ggml-silero-v5.1.2.bin \
  https://huggingface.co/ggml-org/whisper-vad/resolve/9ffd54a1e1ee413ddf265af9913beaf518d1639b/ggml-silero-v5.1.2.bin
npm install
npm run tape:use        # builds the UI and ~/Applications/Tape.app, then starts it from this checkout
```

The Tape window opens on **Set up Tape** the first time, and on every launch while a permission, the model or a tool is missing: it downloads the models (with resume and a SHA-256 check), shows the permissions with buttons to System Settings, the extension folder to load, and **Connect Agent…**. The menu's **Doctor…** shows the same checks later (`tape://setup`, `tape://doctor`, or http://localhost:47823/doctor). Recording works without the model; transcripts wait for it.

1. First recording: allow **Microphone** and **Screen & System Audio Recording** for Tape, then quit and reopen it. The app is signed with a local certificate (`apps/macos/signing.sh`), so later builds keep these permissions.
2. Browser: `chrome://extensions` → Developer mode → **Load unpacked** → `~/Library/Application Support/Tape/extension` (press ⌘⇧G in the dialog to paste the path). `tape:use` keeps that folder in sync with the running checkout. Works in any Chromium browser (Helium, Chrome, Arc, Brave). The daemon accepts only this extension's ID (`eadginnlmnbjmbijlfekmiejefbhecfa`, fixed by the `key` in its manifest); if the popup stays disconnected after an update, remove the extension and load it unpacked again. A copy with another ID needs `TAPE_EXTENSION_IDS=<id>` in the daemon's environment.
3. Agents: menu bar → **Connect Agent…** (or `open tape://connect`). Pick Claude Code, Claude Desktop, Codex, Cursor or VS Code and press **Add**; Tape registers its MCP server through the agent's CLI or config file. Each agent also shows the manual command or JSON. By hand, for Claude Code:
   `claude mcp add -s user tape -- /bin/sh ~/Library/Application\ Support/Tape/bin/tape-mcp` (a launcher Tape rewrites on every start to run its current MCP server, so it survives moving or updating the app)

## Recording

- **⌃⌥⌘R** starts and stops, or the menu bar icon, or `open tape://start` / `tape://stop`. `tape://library`, `tape://connect`, `tape://setup` and `tape://doctor` open the window.
- It records the display under the mouse pointer, with the microphone.
- Menu setting **Capture Active Tab Only** (on by default): network and console come only from the browser tab in front, following you when you switch tabs; other tabs' events never leave the browser. Turn it off to capture every open tab. Each recording notes which one it used.
- On stop, the link (`http://localhost:47823/r/<id>`) is copied to the clipboard. Paste it to the agent.
- **Open Library** (⌘L in the menu) opens the Tape window; recent recordings in the menu open there too. While the window is open, Tape is in the Dock and ⌘-Tab. The same library is at http://localhost:47823 in any browser.

## MCP tools

| Tool              | What it returns                                                                                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `get_recording`   | Start here. One timeline of voiceover, navigations, clicks, typing, API calls and console errors as `[M:SS #index]`.                                               |
| `get_frames`      | JPEG frames: `overview` grid, `at` timestamps, or `window`. `size` small/medium/large/full; `region` crops to zoom into part of the screen; `saveTo` writes files. |
| `get_transcript`  | Voiceover as WebVTT, plain text or JSON segments.                                                                                                                  |
| `get_network`     | Requests with bodies and headers. Filters: `statusCode` (`4xx`, `failed`), `method`, `host`, `contentType`, `index`, `fromMs`/`toMs`.                              |
| `get_console`     | Console output and uncaught errors with stacks.                                                                                                                    |
| `get_events`      | Everything, including clicks with CSS selectors.                                                                                                                   |
| `list_recordings` | Recent recordings with links.                                                                                                                                      |

## Capture details

- fetch and XHR: method, URL, status, timing, request and response headers and bodies (text up to 200 KB). `authorization`, `cookie` and similar headers are redacted.
- Documents and any failed asset (404 image, blocked script) come from `chrome.webRequest`.
- Console: every level, plus uncaught errors and unhandled rejections.
- Clicks with a CSS selector and label; typed values on change, with password and card fields masked.
- The extension stays passive until the daemon says a recording runs.

## One Tape, many worktrees

One Tape runs on the Mac at a time: one app, one daemon on :47823, one library. `npm run tape:use` picks which checkout it runs.

```sh
npm run tape:use                  # this worktree
npm run tape:use -- main          # the main checkout, fast-forwarded to origin/main first
npm run tape:use -- <branch|path> # the worktree with that branch, or that folder
npm run app:build                 # same as tape:use --rebuild
```

Run without a terminal (an agent's shell, a script), it refuses unless given `--yes` (`npm run tape:use -- --yes`), so an agent in another worktree cannot replace your Tape by accident.

It prepares the checkout (`npm install` when the lockfile changed, the UI build), refuses while a recording runs (`--force` overrides), stops every Tape app and the daemon on :47823 (also one under `npm run dev`), then starts Tape from the chosen checkout. The menu shows which one runs (**Running <branch> @ <commit>**), and so does `/api/health` (`checkout`).

Nothing has to be redone by hand after a switch:

| Stays put                                      | So that                                                                                                                           |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `~/Applications/Tape.app`                      | It is rebuilt only when its Swift code differs, and signed with the same local certificate, so permissions survive.               |
| `~/Library/Application Support/Tape/checkout`  | A link to the live checkout. The app starts the daemon from it; **Connect Agent…** registers the MCP server with a path under it. |
| `~/Library/Application Support/Tape/extension` | The browser loads this copy. It carries the checkout's extension hash; when the daemon's differs, the extension reloads itself.   |

Stale copies of Tape.app (old builds in worktrees, scratch folders) are unregistered from Launch Services, so `tape://` links reach the installed app.

Agents in other worktrees prove their changes with the `verify-tape` skill, which runs an isolated daemon on its own port and never touches this one.

## Development

```sh
npm run dev         # Vite on :5173 with hot reload (proxies /api to the daemon) + the daemon in watch mode
npm run build       # builds apps/ui into apps/ui/dist, which the daemon serves
npm test            # daemon unit + integration (real ffmpeg, real whisper if the model is present) and swift test
npm run test:e2e    # loads the extension into Playwright's Chromium against a test page
npm run typecheck   # tsc for daemon and UI, swift build for the app
node apps/daemon/scripts/ui-screenshots.ts http://localhost:47823 <id> /tmp/shots
```

To prove a change in the running product (isolated daemon, real extension, MCP, viewer, kept evidence), follow `.agents/skills/verify-tape/SKILL.md`.

If Tape.app is running, its daemon already holds :47823 and the dev daemon exits; Vite then proxies to the app's daemon, which serves the checkout picked by `tape:use`. For daemon work, `tape:use` that worktree first.

UI work in the Tape window: point it at the Vite dev server, then reopen the window.

```sh
defaults write app.tape.recorder uiURL http://localhost:5173
defaults delete app.tape.recorder uiURL   # back to the daemon's build (tape:use also clears it)
```

Web Inspector for the window: Safari → Develop → _your Mac_ → Tape.

The page reaches the app through `window.webkit.messageHandlers.tape` (`apps/ui/src/native.ts`, `apps/macos/Sources/Tape/MainWindow.swift`): start/stop recording and copying to the pasteboard. Everything else goes through the daemon's HTTP API, like in a browser.

Environment: `TAPE_HOME` (data root), `TAPE_PORT` (default 47823), `TAPE_URL` (link base), `TAPE_LANGUAGE` (default `auto`), `TAPE_WHISPER_MODEL`, `TAPE_VAD_MODEL`, and for the setup screen's download `TAPE_WHISPER_MODEL_URL` / `TAPE_WHISPER_MODEL_SHA256`, `TAPE_VAD_MODEL_URL` / `TAPE_VAD_MODEL_SHA256` (a mirror, or a local fixture in tests; the pinned values are in `apps/daemon/src/core/models.ts`).

## Later

- Hosted links: the daemon's HTTP API is the shape a hosted server would expose; the MCP server would read from it instead of the local folder.
- Traffic outside the browser (iOS Simulator, Electron) through a local proxy.

## License

MIT, see [LICENSE](LICENSE).
