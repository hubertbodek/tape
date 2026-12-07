# Contributing to Tape

Thanks for helping improve Tape. This guide covers local setup, the monorepo layout, worktrees, development commands, and the proof rules for pull requests.

By participating in this project, you agree to follow [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## Prerequisites

- macOS 15 or newer on Apple silicon (`arm64`)
- Xcode Command Line Tools with Swift 6+ (`xcode-select --install`)
- Node.js 22.23.4 or newer (native TypeScript execution; Astro 7 in `apps/site` needs 22.23.4)
- Homebrew (`ffmpeg` and `whisper-cpp`; add `cmake` if you build a self-contained release app)

## Setup

One command checks prerequisites, installs Homebrew dependencies if missing, downloads and verifies both models, runs `npm install`, builds `~/Applications/Tape.app`, and starts it from your checkout:

```sh
git clone https://github.com/hubertbodek/tape.git && cd tape && ./scripts/install.sh
```

Or run the steps by hand:

```sh
brew install whisper-cpp ffmpeg
mkdir -p ~/Library/Application\ Support/Tape/models
curl -L -o ~/Library/Application\ Support/Tape/models/ggml-large-v3-turbo.bin \
  https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-large-v3-turbo.bin
# optional, recommended: voice activity detection for sharper voiceover timestamps
curl -L -o ~/Library/Application\ Support/Tape/models/ggml-silero-v5.1.2.bin \
  https://huggingface.co/ggml-org/whisper-vad/resolve/9ffd54a1e1ee413ddf265af9913beaf518d1639b/ggml-silero-v5.1.2.bin
npm install
npm run tape:use        # builds apps/ui and ~/Applications/Tape.app, then starts it from this checkout
```

Then finish the three one-time steps (also shown in **Set up Tape** on first launch):

1. **Permissions.** On your first recording, allow **Microphone** and **Screen & System Audio Recording** for Tape, then quit and reopen it. Dev builds are signed with a local certificate (`apps/macos/signing.sh`), so later dev builds keep these permissions.
2. **Browser extension.** Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select `~/Library/Application Support/Tape/extension` (press ⌘⇧G in the file dialog to paste the path). `npm run tape:use` keeps that folder in sync with the running checkout. The daemon accepts only Tape's pinned extension ID (`eadginnlmnbjmbijlfekmiejefbhecfa`, derived from `key` in `apps/extension/manifest.json`); a copy with another ID requires `TAPE_EXTENSION_IDS=<id>` in the daemon's environment.
3. **Agent.** Open menu bar → **Connect Agent…** (or `open tape://connect`), pick your agent, and press **Add**.

## Repository layout

Tape is an npm workspaces monorepo run with [Turborepo](https://turborepo.com).

| Path             | What it is                                                                                                                                                                                                                                                                                      |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/macos`     | Swift menu bar app: hotkey, ScreenCaptureKit + microphone capture, and the Tape window (`WKWebView` showing `apps/ui`).                                                                                                                                                                         |
| `apps/daemon`    | Node daemon and MCP server: recording store, `whisper.cpp` and `ffmpeg` processing, HTTP API, WebSocket hub for the extension, and static serving of the built UI.                                                                                                                              |
| `apps/ui`        | React + Vite app with Tailwind CSS and shadcn/ui on UI SDK (preset `b3XobElBXE`, `components.json`): library, recording viewer, setup, doctor, and Connect Agent. The same build runs in the Tape window and in any browser. Add components with `npx shadcn@latest add <name>` from `apps/ui`. |
| `apps/extension` | Chromium MV3 extension, loaded unpacked. No build step.                                                                                                                                                                                                                                         |
| `apps/site`      | Astro, static output: the public landing page. `npm run dev -w @tape/site` serves it; `.github/workflows/site.yml` builds it on pull requests and deploys it to GitHub Pages from `main`.                                                                                                       |
| `e2e`            | End-to-end tests of the viewer in Chromium and WebKit, written with [e2e](https://github.com/e2e-inc/e2e); see [`e2e/README.md`](e2e/README.md).                                                                                                                                                |
| `assets/brand`   | Brand mark and logos. `swift assets/brand/render-icons.swift` renders the app and extension icons from the mark's geometry.                                                                                                                                                                     |
| `scripts`        | Repo scripts: `install.sh`, `tape-use.sh`, `version.mts`, `third-party-notices.mts`.                                                                                                                                                                                                            |

## One Tape, many worktrees

One Tape runs on your Mac at a time: one app, one daemon on `:47823`, and one library. `npm run tape:use` picks which checkout it runs.

```sh
npm run tape:use                  # this worktree
npm run tape:use -- main          # the main checkout, fast-forwarded to origin/main first
npm run tape:use -- <branch|path> # the worktree with that branch, or that folder
npm run app:build                 # same as tape:use --rebuild
```

When run without a terminal (an agent's shell or a script), `tape:use` refuses unless given `--yes` (`npm run tape:use -- --yes`), so an agent in another worktree cannot replace your running Tape by accident.

`tape:use` prepares the checkout (`npm install` when the lockfile changed, UI build), refuses while a recording runs (`--force` overrides), stops every Tape app and the daemon on `:47823` (including one under `npm run dev`), then starts Tape from the chosen checkout. The menu bar shows which checkout is active (**Running `<branch>` @ `<commit>`**), and `/api/health` includes the same `checkout` field.

Nothing needs to be redone by hand after switching worktrees:

| Stays put                                      | Why                                                                                                                                |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `~/Applications/Tape.app`                      | Rebuilt only when its Swift code or build inputs change, and signed with the same local certificate, so macOS permissions survive. |
| `~/Library/Application Support/Tape/checkout`  | Symlink to the active checkout. Dev builds start the daemon from it, and the MCP launcher points through it.                       |
| `~/Library/Application Support/Tape/extension` | The folder Chromium loads unpacked. Stamped with the checkout's extension hash; when the daemon's hash differs, it reloads itself. |

Stale copies of `Tape.app` (old builds in worktrees or scratch folders) are unregistered from Launch Services so `tape://` links always reach the installed app.

## Development commands

```sh
npm run dev              # Vite on :5173 with hot reload (proxies /api to the daemon) + daemon in watch mode
npm run build            # builds apps/ui into apps/ui/dist, which the daemon serves
npm test                 # daemon unit + integration tests (real ffmpeg, real whisper if the model is present) and swift test
npm run test:e2e         # the extension in Playwright's Chromium, then the viewer e2e suites (e2e/README.md)
npm run typecheck        # tsc for daemon and UI, swift build for the macOS app
npm run format           # format the repo with oxfmt
npm run format:check     # check formatting with oxfmt
npm run version:check    # check that every package.json, lockfile, and manifest.json share one version
npm run notices:generate # regenerate THIRD_PARTY_NOTICES.md from bundled binaries, models, and npm bundles
npm run notices:check    # verify THIRD_PARTY_NOTICES.md is up to date
node apps/daemon/scripts/ui-screenshots.ts http://localhost:47823 <id> /tmp/shots
```

If `Tape.app` is already running, its daemon holds `:47823` and the dev daemon exits; Vite then proxies `/api` to the app's daemon. For daemon changes, run `npm run tape:use` in your worktree first, or test against an isolated daemon with `verify-tape`.

### UI work in the Tape window

Point the `WKWebView` at the Vite dev server, then reopen the window:

```sh
defaults write app.tape.recorder uiURL http://localhost:5173
defaults delete app.tape.recorder uiURL   # back to the daemon's build (tape:use also clears it)
```

Open Web Inspector for the Tape window from **Safari → Develop → _your Mac_ → Tape**.

The page communicates with the native Swift app through `window.webkit.messageHandlers.tape` (`apps/ui/src/native.ts`, `apps/macos/Sources/Tape/MainWindow.swift`) for recording toggle, permissions, copy, diagnostics, Finder reveal, and relaunch. Everything else uses the daemon's HTTP API, identical to running in a browser.

### Environment variables

| Variable                                        | Purpose                                                                                                           |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `TAPE_HOME`                                     | Data root (default: `~/Library/Application Support/Tape`).                                                        |
| `TAPE_PORT`                                     | Daemon port (default: `47823`).                                                                                   |
| `TAPE_URL`                                      | Base URL for generated recording links (default: `http://localhost:<port>`).                                      |
| `TAPE_LANGUAGE`                                 | Whisper language code (default: `auto`).                                                                          |
| `TAPE_WHISPER_MODEL` / `TAPE_VAD_MODEL`         | Explicit paths to model files on disk.                                                                            |
| `TAPE_WHISPER_MODEL_URL` / `_SHA256`            | Override the Whisper model download source and checksum (for mirrors or test fixtures).                           |
| `TAPE_VAD_MODEL_URL` / `_SHA256`                | Override the Silero VAD model download source and checksum.                                                       |
| `TAPE_FFMPEG` / `TAPE_FFPROBE` / `TAPE_WHISPER` | Explicit paths to media binaries (take precedence over bundled tools and `PATH`).                                 |
| `TAPE_EXTENSION_IDS`                            | Comma-separated extra Chrome extension IDs allowed to connect to the daemon WebSocket and write API.              |
| `TAPE_AUTO_TITLE`                               | `0` turns off automatic recording titles.                                                                         |
| `TAPE_OLLAMA_URL`                               | Local Ollama for titles; loopback only (default: `http://127.0.0.1:11434`).                                       |
| `TAPE_OLLAMA_MODEL`                             | Ollama model for titles (default: the smallest installed chat model).                                             |
| `TAPE_TITLE_HELPER`                             | Path to the binary that answers `--generate-title` with Apple FoundationModels (default: the running `Tape.app`). |

## Reporting bugs

Use the issue templates on [GitHub](https://github.com/hubertbodek/tape/issues/new/choose) (defined in `.github/ISSUE_TEMPLATE/`). For bug reports, run menu bar → **Copy Diagnostics** (or press **Copy diagnostics** on the **Doctor…** page), check the copied text, and paste it into the **Diagnostics** field. Do not paste raw `~/Library/Logs/Tape/daemon.log`, which is not redacted.

For security vulnerabilities, follow [SECURITY.md](SECURITY.md) instead of opening a public issue.

## Verification and pull requests

CI (`.github/workflows/ci.yml`) runs `npm run format:check`, `npm run version:check`, `npm run notices:check`, `npm run typecheck`, `npm test`, and `npm run test:e2e` in parallel `ubuntu-24.04` jobs that each finish in under a minute, behind the `format, typecheck, test, e2e` gate check. The daemon tests run on Linux (a tone stands in for the macOS `say` voiceover, and the transcription test skips without it). WebKit and the viewer suite run in slim images of Playwright's browsers with their system packages and fonts (`.github/ci-image`, pinned by digest in `ci.yml`'s `CI_IMAGE` and, WebKit alone, `CI_IMAGE_WEBKIT`), whose fonts the screenshots were made with; the daemon suite's Chromium and the extension suite run on the runner. The Swift build and tests run on `macos-15` only when `apps/macos` changes, because GitHub's macOS runners can queue for minutes.

Tests have no retries and no fixed sleeps: a test waits for the state it checks, never for a number of milliseconds, so a slow runner makes it slower, never red. A test that fails once is a bug to fix, not to rerun.

### Proof rules (including for coding agents)

If you use a coding agent, or if you change anything under `apps/daemon`, `apps/extension`, or `apps/ui`, follow the full rules in [AGENTS.md](AGENTS.md) before opening a PR:

1. `npm run typecheck`, `npm test`, and `npm run format:check` must pass. Run `npm run test:e2e` when `apps/extension` or `apps/ui` changed.
2. Prove changes to `apps/daemon`, `apps/extension`, or `apps/ui` in the running product using the `verify-tape` skill (`.agents/skills/verify-tape/SKILL.md`): launch an isolated daemon (which never touches your running Tape), run doctor, run the journey for every touched feature, and clean up. If no check covers the behaviour you changed, add one (viewer UI behaviour to the `e2e/` suites, the rest to `journey.ts`) and confirm it fails without your change.
3. Put the proof in your PR description: the run directory, `N/N checks passed`, the evidence paths, screenshots for UI changes, and every human step left unverified (such as recording through `Tape.app` with ScreenCaptureKit).

Docs-only and test-only changes need step 1 only. If you change bundled binaries, pinned models, or production npm dependencies, also run `npm run notices:generate` so `THIRD_PARTY_NOTICES.md` stays accurate (checked in CI by `npm run notices:check`).

## Release builds

For self-contained release builds (`apps/macos/build.sh --release`), signing, versioning (`npm run version:set -- <x.y.z>`), and cutting a GitHub Release, see [apps/macos/RELEASE.md](apps/macos/RELEASE.md).
