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

```sh
brew install whisper-cpp ffmpeg
mkdir -p ~/Library/Application\ Support/Tape/models
curl -L -o ~/Library/Application\ Support/Tape/models/ggml-large-v3-turbo.bin \
  https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo.bin
# optional, recommended: voice activity detection for accurate voiceover timestamps
curl -L -o ~/Library/Application\ Support/Tape/models/ggml-silero-v5.1.2.bin \
  https://huggingface.co/ggml-org/whisper-vad/resolve/main/ggml-silero-v5.1.2.bin
npm install
npm run app:build       # builds the UI, then builds and installs ~/Applications/Tape.app
open ~/Applications/Tape.app
```

1. First recording: allow **Microphone** and **Screen & System Audio Recording** for Tape, then quit and reopen it. The app is signed ad hoc, so every `npm run app:build` makes macOS ask again.
2. Browser: `chrome://extensions` → Developer mode → **Load unpacked** → `apps/extension/`. Works in any Chromium browser (Helium, Chrome, Arc, Brave).
3. Agents: menu bar → **Connect Agent…** (or `open tape://connect`). Pick Claude Code, Claude Desktop, Codex, Cursor or VS Code and press **Add**; Tape registers its MCP server through the agent's CLI or config file. Each agent also shows the manual command or JSON. By hand, for Claude Code:
   `claude mcp add -s user tape -- node "$PWD/apps/daemon/src/mcp/main.ts"` (run from the repo root)

## Recording

- **⌃⌥⌘R** starts and stops, or the menu bar icon, or `open tape://start` / `tape://stop`. `tape://library` and `tape://connect` open the window.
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

If Tape.app is running, its daemon already holds :47823 and the dev daemon exits; Vite then proxies to the app's daemon, which is fine for UI work.

UI work in the Tape window: point it at the Vite dev server, then reopen the window.

```sh
defaults write app.tape.recorder uiURL http://localhost:5173
defaults delete app.tape.recorder uiURL   # back to the daemon's build
```

Web Inspector for the window: Safari → Develop → _your Mac_ → Tape.

The page reaches the app through `window.webkit.messageHandlers.tape` (`apps/ui/src/native.ts`, `apps/macos/Sources/Tape/MainWindow.swift`): start/stop recording and copying to the pasteboard. Everything else goes through the daemon's HTTP API, like in a browser.

Environment: `TAPE_HOME` (data root), `TAPE_PORT` (default 47823), `TAPE_URL` (link base), `TAPE_LANGUAGE` (default `auto`), `TAPE_WHISPER_MODEL`, `TAPE_VAD_MODEL`.

## Later

- Hosted links: the daemon's HTTP API is the shape a hosted server would expose; the MCP server would read from it instead of the local folder.
- Traffic outside the browser (iOS Simulator, Electron) through a local proxy.

## License

MIT, see [LICENSE](LICENSE).
