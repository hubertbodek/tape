# Changelog

Each release's section becomes its notes on GitHub Releases. Write new entries under **Unreleased**; cutting a release renames that heading to the version (`apps/macos/RELEASE.md` → Cutting a release).

## [Unreleased]

The first downloadable build: a self-signed Tape.app on a DMG, for macOS 15 or newer on Apple silicon. macOS blocks it until you allow it once under System Settings → Privacy & Security → **Open Anyway** (README → Install).

### Added

- Record the screen and microphone from the menu bar (⌃⌥⌘R); the voiceover is transcribed on this Mac with whisper.cpp.
- The browser extension captures network requests with bodies, console output, clicks and typing alongside the recording.
- Agents read recordings over MCP: timeline, frames, transcript, network and console. **Connect Agent…** registers Tape with Claude Code, Claude Desktop, Codex, Cursor or VS Code.
- The Tape window: the library and the recording viewer.
- Tape.app carries its own Node, daemon, UI, extension, ffmpeg and whisper.cpp; no repository checkout or Homebrew is needed.
- **Set up Tape** on first launch: downloads the transcription model on request, walks through permissions, the extension and connecting an agent. **Doctor…** shows the same checks later.
- Agents run Tape's MCP server through a launcher that follows the app when it moves or updates.
- Every release is signed with the same certificate, so Microphone and Screen Recording permissions carry over to the next version.
- Tape updates itself: it checks once a day (or from **Check for Updates…** in the menu), installs the new version and restarts. It never updates during a recording.
