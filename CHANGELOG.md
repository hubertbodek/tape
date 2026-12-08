# Changelog

Each release's section becomes its notes on GitHub Releases. Write new entries under **Unreleased**; cutting a release renames that heading to the version (`apps/macos/RELEASE.md` → Cutting a release).

## [Unreleased]

### Added

- **Connect Agent…** registers Tape with Antigravity too, in `~/.gemini/config/mcp_config.json`.
- Tape reads the screen after each recording, on this Mac: it finds the moments the screen visibly changed and, with Apple Vision, the text on screen then, in terminals, native apps and canvases too. Agents get only those frames with `get_frames` mode `changes`, each with its text; `list_recordings` and the viewer's filter search that text. Nothing is downloaded and nothing leaves the Mac.
- Secrets on screen stay out of what agents see: `get_frames` fills black any API key, token, private key, `.env` value or card number it finds in the text on screen, in every frame it sends, and the screen text agents read says `[redacted: …]` instead. Detection runs on this Mac with fixed rules. The viewer lists what was hidden under **Redacted N regions**, where you can turn each one off or draw a box over anything else. The video itself is unchanged.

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
