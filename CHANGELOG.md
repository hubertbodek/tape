# Changelog

Each release's section becomes its notes on GitHub Releases. Write new entries under **Unreleased**; cutting a release renames that heading to the version (`apps/macos/RELEASE.md` → Cutting a release).

## [Unreleased]

### Added

- Agents on another machine can read your recordings. Run your own Tape Server (`apps/server`, Node or Docker), connect it under **Settings… → Server**, and register the agent with the command from **Connect Agent… → Remote machine**. **Send & copy ref** sends a recording or screenshot and copies its `tape://r/<id>` ref; **Auto** sends every new one. The agent reads it over remote MCP while your Mac sleeps. The server deletes a recording 14 days after it was last sent (`TAPE_SERVER_RETENTION_DAYS`).

## [0.2.0] - 2026-12-18

The first public release: signed with an Apple Developer ID and notarized, downloadable from [hubertbodek.github.io/tape](https://hubertbodek.github.io/tape/), for macOS 15 or newer on Apple silicon.

### Changed

- Tape is signed with an Apple Developer ID and notarized by Apple: the DMG from the website or GitHub Releases opens with a double-click, without **Open Anyway**. If you ran an earlier self-signed build, macOS asks for Microphone and Screen Recording once more.

- `get_recording` reads shorter on busy pages: successful requests that no click or typing asked for (polling, prefetching, what a page fetches while it loads, including a page a click opens) are counted in one line, `+ 96 successful GET requests to 7 hosts`, instead of one line each. Failures, `POST`/`PUT`/`PATCH`/`DELETE`, page loads and WebSockets keep their lines, and `get_network` and `get_events` still return every request.

### Added

- Screenshots: press ⌃⌥⌘S and drag over an area (Space picks a window; the menu bar also takes a window or the full screen, and `open tape://capture` works from a script). The picture shows as a thumbnail to copy, drag or edit; the editor draws arrows, rectangles and text, blurs or pixelates, and crops, with undo and redo. A screenshot gets a `tape://` ref like a recording, with the front browser tab's URL, console errors and failed requests from the minutes before. Agents read the annotated picture with `get_recording`, and `list_recordings` takes `kind`; the library filters by kind. Change the shortcut under **Settings…**.
- **Connect Agent…** registers Tape with Antigravity too, in `~/.gemini/config/mcp_config.json`.
- Tape reads the screen after each recording, on this Mac: it finds the moments the screen visibly changed and, with Apple Vision, the text on screen then, in terminals, native apps and canvases too. Agents get only those frames with `get_frames` mode `changes`, each with its text; `list_recordings` and the viewer's filter search that text. Nothing is downloaded and nothing leaves the Mac.
- Agent chats get a real title instead of "Inspect Tape reference": once a stopped recording has its title, Tape swaps the copied ref for one that carries it (`tape://42/coupon-returns-422`) if the clipboard still holds the ref, and **Copy Last Tape** copies that one. Agents that can rename their conversation, like T3 Code's, are asked to name it after the recording.
- The browser extension captures Server-Sent Events (`EventSource` and `fetch` event streams) and WebSocket messages while recording: each connection is one row in the Network tab that opens to its messages with time and direction, and `get_network` / `get_events` list them by index or time window. Each connection keeps its first 500 messages or 256 KB.

### Changed

- `get_frames` no longer takes `saveTo`. Writing frames to disk is its own MCP tool, `save_frames`.

### Fixed

- Agents in Claude Code's plan mode can look at a recording: `get_frames` is now a read-only tool. Plan mode refused it before, so an agent planning from a recording never saw the screen.

## [0.1.0] - 2026-12-07

The first downloadable build: a self-signed Tape.app on a DMG, for macOS 15 or newer on Apple silicon. macOS blocks it until you allow it once under System Settings → Privacy & Security → **Open Anyway** (README → Install).

### Added

- Record the screen and microphone from the menu bar (⌃⌥⌘R), and restart or discard a running recording; the voiceover is transcribed on this Mac with whisper.cpp.
- The browser extension captures network requests with bodies, console output, clicks and typing alongside the recording.
- Numbered `tape://` refs (`tape://42`, `tape://42/@0:09`, `tape://42#12`, `tape://latest`) that agents read over MCP: timeline, frames, transcript, network and console. **Connect Agent…** registers Tape with Claude Code, Claude Desktop, Codex, Cursor or VS Code.
- The Tape window: the library (with recording deletion and Back/Forward navigation) and the recording viewer (with theater, full screen, side panel and tape strip views).
- Local AI titles generated on this Mac via Apple FoundationModels on macOS 26+ or a local Ollama model.
- Tape.app carries its own Node, daemon, UI, extension, ffmpeg and whisper.cpp; no repository checkout or Homebrew is needed.
- **Set up Tape** on first launch: downloads the transcription model on request, walks through permissions, the extension and connecting an agent. **Doctor…** shows the same checks later.
- Agents run Tape's MCP server through a launcher that follows the app when it moves or updates.
- Every release is signed with the same certificate, so Microphone and Screen Recording permissions carry over to the next version.
- Data retention: Tape moves recordings older than 2 weeks to the Trash, on start and about once a day, never one that is recording or processing. **Settings…** (⌘,) changes it to 1 week, 30 days, 90 days or Never. A library from an earlier build keeps everything for 7 days after the update and shows how many recordings will go and when.
- Tape updates itself: it checks once a day (or from **Check for Updates…** in the menu), installs the new version and restarts. It never updates during a recording.
