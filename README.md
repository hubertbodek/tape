# Tape

Record your screen while you talk. Tape saves the video, transcribes your voice on this Mac, and captures the browser's network requests and console alongside. You hand an agent the link; it reads everything over MCP.

```
menu bar app (Swift)  ──HTTP──▶  daemon (Node, :47823)  ◀──WebSocket──  browser extension (MV3)
 ScreenCaptureKit + mic           stores recordings,                     fetch/XHR with bodies,
 → video.mp4                      whisper.cpp, viewer UI                  console, clicks, typing
                                         │
                                         ▼
                      ~/Library/Application Support/Tape/recordings/<id>/
                      meta.json · video.mp4 · events.jsonl · transcript.json/.vtt · poster.jpg
                                         ▲
                                  MCP server (stdio) ── agents
```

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
app/build.sh            # builds and installs ~/Applications/Tape.app
open ~/Applications/Tape.app
```

1. First recording: allow **Microphone** and **Screen & System Audio Recording** for Tape, then quit and reopen it. The app is signed ad hoc, so every `app/build.sh` makes macOS ask again.
2. Browser: `chrome://extensions` → Developer mode → **Load unpacked** → `extension/`. Works in any Chromium browser (Helium, Chrome, Arc, Brave).
3. Agents: register the MCP server, e.g. for Claude Code
   `claude mcp add -s user tape -- node "$PWD/src/mcp/main.ts"` (run from the repo root)

## Recording

- **⌃⌥⌘R** starts and stops, or the menu bar icon, or `open tape://start` / `tape://stop`.
- It records the display under the mouse pointer, with the microphone.
- Menu setting **Capture Active Tab Only** (on by default): network and console come only from the browser tab in front, following you when you switch tabs; other tabs' events never leave the browser. Turn it off to capture every open tab. Each recording notes which one it used.
- On stop, the link (`http://localhost:47823/r/<id>`) is copied to the clipboard. Paste it to the agent.
- The library is at http://localhost:47823.

## MCP tools

| Tool | What it returns |
| --- | --- |
| `get_recording` | Start here. One timeline of voiceover, navigations, clicks, typing, API calls and console errors as `[M:SS #index]`. |
| `get_frames` | JPEG frames: `overview` grid, `at` timestamps, or `window`. `size` small/medium/large/full; `region` crops to zoom into part of the screen; `saveTo` writes files. |
| `get_transcript` | Voiceover as WebVTT, plain text or JSON segments. |
| `get_network` | Requests with bodies and headers. Filters: `statusCode` (`4xx`, `failed`), `method`, `host`, `contentType`, `index`, `fromMs`/`toMs`. |
| `get_console` | Console output and uncaught errors with stacks. |
| `get_events` | Everything, including clicks with CSS selectors. |
| `list_recordings` | Recent recordings with links. |

## Capture details

- fetch and XHR: method, URL, status, timing, request and response headers and bodies (text up to 200 KB). `authorization`, `cookie` and similar headers are redacted.
- Documents and any failed asset (404 image, blocked script) come from `chrome.webRequest`.
- Console: every level, plus uncaught errors and unhandled rejections.
- Clicks with a CSS selector and label; typed values on change, with password and card fields masked.
- The extension stays passive until the daemon says a recording runs.

## Development

```sh
npm test            # unit + integration (real ffmpeg, real whisper if the model is present)
npm run test:e2e    # loads the extension into Playwright's Chromium against a test page
npm run typecheck
cd app && swift test
node scripts/ui-screenshots.ts http://localhost:47823 <id> /tmp/shots
```

Environment: `TAPE_HOME` (data root), `TAPE_PORT` (default 47823), `TAPE_URL` (link base), `TAPE_LANGUAGE` (default `auto`), `TAPE_WHISPER_MODEL`, `TAPE_VAD_MODEL`.

## Later

- Hosted links: the daemon's HTTP API is the shape a hosted server would expose; the MCP server would read from it instead of the local folder.
- Traffic outside the browser (iOS Simulator, Electron) through a local proxy.

## License

MIT, see [LICENSE](LICENSE).
