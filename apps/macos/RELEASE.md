# Release Tape.app

`apps/macos/build.sh --release [dest-dir]` builds a Tape.app that runs without the repo, Homebrew Node or `TapeRoot`. It writes `dest-dir/Tape.app` (default `<repo>/dist/Tape.app`) and installs nothing. It needs Apple silicon and `npm ci` in the repo.

The dev build (`build.sh`, `npm run tape:use`) is unchanged: it writes `TapeNode` and `TapeRoot` into `Info.plist` and runs the daemon from the checkout.

## Layout

```
Tape.app/Contents/
  Info.plist                no TapeNode / TapeRoot / TapeBuildHash
  MacOS/Tape                the Swift app
  Resources/
    AppIcon.icns
    bin/node                Node (official darwin-arm64 build, keeps its own signature)
    licenses/node-LICENSE   Node's LICENSE
    daemon/main.mjs         the daemon, bundled with its dependencies (esbuild)
    daemon/mcp.mjs          the stdio MCP server, bundled the same way
    ui/                     the built apps/ui (index.html, assets/), built straight into the bundle
    extension/              apps/extension without dotfiles or version.json
```

- **Node** is pinned in `build.sh` (`NODE_VERSION`, `NODE_SHA256`). The script downloads the tarball into `~/Library/Caches/Tape/node` and checks it against the pinned SHA-256 and the line in nodejs.org's `SHASUMS256.txt`. To bump Node, change both values together.
- **Bundles** come from `apps/daemon/scripts/bundle.ts`. It defines `TAPE_RELEASE`, so `apps/daemon/src/core/layout.ts` resolves the UI, extension and MCP server relative to `Resources/` (one level above `daemon/`) instead of the checkout.
- **Signing**: the app is signed with the local identity from `signing.sh`, like the dev build. `bin/node` keeps the Node.js project's Developer ID signature.

## How the app starts the daemon

`Daemon.Launch.pick` in `Sources/Tape/Daemon.swift`:

1. `TapeNode` and `TapeRoot` in `Info.plist` (dev build): `<TapeNode> <TapeRoot>/apps/daemon/src/daemon/main.ts`, cwd `TapeRoot`, `TAPE_ROOT=<TapeRoot>`, PATH prefixed with `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`.
2. Otherwise, when `Resources/bin/node` and `Resources/daemon/main.mjs` exist (release build): `Resources/bin/node Resources/daemon/main.mjs`, cwd `Resources`, no `TAPE_ROOT`, PATH prefixed with `Resources/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`.
3. Otherwise the menu shows an error.

## What the bundled daemon does differently

- `/api/health` has no `checkout`, so the menu shows no "Running <branch>" row.
- Before it listens, when the port is free, it copies `Resources/extension` to `<TAPE_HOME>/extension` (`~/Library/Application Support/Tape/extension`, the folder the browser loads unpacked) when that copy's `version.json` has a different hash. The extension then reloads itself on the daemon's next hello, so an app update updates the extension.
- "Connect agent" registers `Resources/bin/node Resources/daemon/mcp.mjs`. That path changes when the app moves; #18 replaces it with a stable launcher.

## For the next sub-issues

- **#16 (ffmpeg, ffprobe, whisper-cli)**: put them in `Resources/bin/`. The release daemon already gets `Resources/bin` first on PATH, and `findTool` (`apps/daemon/src/core/media.ts`) searches PATH before Homebrew.
- **#18 (MCP launcher)**: the MCP server is `Resources/daemon/mcp.mjs`, run by `Resources/bin/node`. `MCP_ENTRY` in `layout.ts` and `DEFAULT_ENTRY` in `apps/daemon/src/daemon/agents.ts` choose what gets registered.
- **#19 (release workflow)**: run `build.sh --release <dir>`, then package `<dir>/Tape.app`. Version, DMG and the CI signing identity are not set here.
- **Known gaps**: the app uses any daemon already answering on :47823, so after an update a previous version's daemon that outlived its app (crash, force quit) keeps running until it stops, and the extension is not updated until then. `bin/node` sits in `Resources`, as #15 asked; Apple expects helper executables in `Contents/MacOS` or `Contents/Helpers`, so check that before notarization (#20). Whether a downloaded (quarantined) app may run `bin/node` after **Open Anyway** is untested.

## Verifying a release build

`build.sh --release` checks the signature (`codesign --verify --strict --deep`) and unregisters the copy from Launch Services, since it has the installed app's bundle ID and `tape://` scheme.

Do not launch the release app on a Mac where Tape already runs: it uses port 47823 and the default library. Run its daemon isolated with the verify-tape skill instead:

```sh
apps/macos/build.sh --release
S=.agents/skills/verify-tape/scripts
RUN=$(TAPE_VERIFY_APP=dist/Tape.app $S/launch.sh)
node $S/journey.ts "$RUN"
$S/cleanup.sh "$RUN"
```

`launch.sh` copies the app into the run, outside the repo, and starts the bundled Node with a PATH that has no checkout and no Homebrew. Opening the release app on a fresh user account (recording through ScreenCaptureKit, the menu, the window) is a human step.
