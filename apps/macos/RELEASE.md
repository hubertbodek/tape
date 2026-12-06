# Release Tape.app

`apps/macos/build.sh --release [dest-dir]` builds a Tape.app that runs without the repo, Homebrew or `TapeRoot`. It writes `dest-dir/Tape.app` (default `<repo>/dist/Tape.app`) and installs nothing. It needs Apple silicon, `npm ci` in the repo, the Xcode command line tools and cmake (for the media tools, below).

The dev build (`build.sh`, `npm run tape:use`) is unchanged: it writes `TapeNode` and `TapeRoot` into `Info.plist` and runs the daemon from the checkout.

## Layout

```
Tape.app/Contents/
  Info.plist                no TapeNode / TapeRoot / TapeBuildHash; SUFeedURL and SUPublicEDKey (Updates)
  MacOS/Tape                the Swift app
  Frameworks/
    Sparkle.framework       auto-updates (in dev builds too, where it never starts), without its XPC services
  Resources/
    AppIcon.icns
    bin/node                Node (official darwin-arm64 build, keeps its own signature)
    bin/ffmpeg, bin/ffprobe FFmpeg, LGPL build (media-tools.sh)
    bin/whisper-cli         whisper.cpp with Metal (media-tools.sh)
    licenses/               THIRD_PARTY_NOTICES.md (every bundled component), Tape-LICENSE,
                            node-LICENSE, ffmpeg-COPYING.LGPLv2.1, ffmpeg-LICENSE.md,
                            ffmpeg-NOTICE.txt, whisper.cpp-LICENSE, media-tools.sh (the recipe)
    daemon/main.mjs         the daemon, bundled with its dependencies (esbuild)
    daemon/mcp.mjs          the stdio MCP server, bundled the same way
    ui/                     the built apps/ui (index.html, assets/), built straight into the bundle
    extension/              apps/extension without dotfiles or version.json
```

- **Node** is pinned in `build.sh` (`NODE_VERSION`, `NODE_SHA256`). The script downloads the tarball into `~/Library/Caches/Tape/node` and checks it against the pinned SHA-256 and the line in nodejs.org's `SHASUMS256.txt`. To bump Node, change both values together.
- **Bundles** come from `apps/daemon/scripts/bundle.ts`. It defines `TAPE_RELEASE`, so `apps/daemon/src/core/layout.ts` resolves the UI, extension and MCP server relative to `Resources/` (one level above `daemon/`) instead of the checkout.
- **Media tools** come from `apps/macos/media-tools.sh` (next section). `build.sh` copies them from its cache.
- **Signing**: a local build is signed with the local identity from `signing.sh`, like the dev build; the release workflow signs with the release identity instead (`TAPE_SIGN_IDENTITY`, see [Signing identity](#signing-identity)). `bin/node` keeps the Node.js project's Developer ID signature; `bin/ffmpeg`, `bin/ffprobe` and `bin/whisper-cli` are signed with the app's identity (identifiers `app.tape.recorder.<tool>`). Sparkle comes from SwiftPM signed ad hoc, so `build.sh` signs its `Autoupdate`, `Updater.app` and the framework with the same identity before the app.
- **Version**: `CFBundleShortVersionString` and `CFBundleVersion` both come from the root `package.json` (see [Version](#version)); `CFBundleVersion` was `1` before. Sparkle (#21) compares `CFBundleVersion`, so it must keep growing.

## Media tools

`apps/macos/media-tools.sh` builds ffmpeg, ffprobe and whisper-cli for arm64 from pinned source tarballs, each checked against a pinned SHA-256, and prints the directory holding `bin/` and `licenses/`. No binary is committed. The build takes about two minutes on an M1 Pro; after that the script returns the cached copy at once.

- **Cache**: `${TAPE_MEDIA_CACHE:-~/Library/Caches/Tape/media-tools}/<key>`, where `<key>` hashes the script with the SDK, clang and cmake versions, so a change to a version or flag, or a new Xcode, builds afresh. A finished build is published with one `rename`, so concurrent builds never mix. Checked source tarballs are kept in `src/` under the cache. Old keys are not cleaned up.
- **Isolation**: the builds run with `PATH=/usr/bin:/bin:/usr/sbin:/sbin` (cmake by its absolute path), with an empty environment otherwise (`env -i`: none of the caller's `CC`, `CFLAGS`, `LDFLAGS`, `MAKEFLAGS`, `SDKROOT`, `CMAKE_*`; `SDKROOT` is set to the macOS SDK so clang does not search `/usr/local`), cmake told to ignore `/opt/homebrew` and `/usr/local`, ffmpeg with autodetection off and whisper.cpp with OpenMP off, so nothing from Homebrew is linked.
- **Checks**, on every run, cached or not: all three tools are arm64 executables for macOS 15.0 (`vtool -show-build`) whose `otool -L` lists only `/usr/lib/` and `/System/Library/`, `ffmpeg -L` reports the LGPL 2.1, whisper-cli has `--vad`, and every license file is there. A cached build that fails them is rebuilt.
- **macOS**: built for macOS 15.0 and later (`LSMinimumSystemVersion`).
- **Bumping**: change the version and the SHA-256 together, then this section.

Facts for the third-party notices (#24):

| Tool                                 | Version | Source                                                                  | SHA-256                                                            | License           |
| ------------------------------------ | ------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------ | ----------------- |
| FFmpeg (ffmpeg, ffprobe)             | 9.1     | https://ffmpeg.org/releases/ffmpeg-9.1.tar.xz                           | `1a4d394ae63d190a526cd052eb4415c156b5c5e2df37efab41a7de0b8fde2433` | LGPL 2.1 or later |
| whisper.cpp (whisper-cli, with ggml) | 1.9.6   | https://github.com/ggml-org/whisper.cpp/archive/refs/tags/v1.9.6.tar.gz | `7ab15dc88022d2425ad94dcffd8abbf1b6d7018089b4e48d6b40780738e0b445` | MIT               |

- **FFmpeg** is built unmodified with `--cc=clang --arch=arm64 --target-os=darwin --extra-cflags=-mmacosx-version-min=15.0 --extra-ldflags=-mmacosx-version-min=15.0 --disable-autodetect --pkg-config=false --enable-zlib --disable-doc --disable-debug --disable-ffplay --disable-network --disable-devices --disable-protocols --enable-protocol=file,pipe --disable-encoders --enable-encoder=mjpeg,pcm_s16le --disable-muxers --enable-muxer=image2,image2pipe,wav`. There is no `--enable-gpl`, `--enable-version3` or `--enable-nonfree`. All decoders, demuxers and filters stay in; the daemon only reads videos (probe, JPEG frames, 16 kHz WAV for whisper). The app ships `licenses/ffmpeg-NOTICE.txt` (source URL, SHA-256, this line, and the Independent JPEG Group acknowledgment that FFmpeg's JPEG DCT code asks for) and `licenses/media-tools.sh`, the exact recipe. ffmpeg and ffprobe link the system's zlib, CoreFoundation, CoreVideo and CoreMedia.
- **whisper.cpp** is built unmodified with `-DCMAKE_BUILD_TYPE=Release -DCMAKE_OSX_ARCHITECTURES=arm64 -DCMAKE_OSX_DEPLOYMENT_TARGET=15.0 -DWHISPER_BUILD_IS_DEV=OFF -DBUILD_SHARED_LIBS=OFF -DGGML_NATIVE=OFF -DGGML_OPENMP=OFF -DGGML_METAL=ON -DGGML_METAL_EMBED_LIBRARY=ON -DGGML_BLAS=ON -DGGML_ACCELERATE=ON -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=OFF -DWHISPER_SDL2=OFF -DWHISPER_CURL=OFF -DWHISPER_COREML=OFF -DWHISPER_COMMON_FFMPEG=OFF -DGGML_LLAMAFILE=OFF -DGGML_CPU_KLEIDIAI=OFF "-DCMAKE_IGNORE_PREFIX_PATH=/opt/homebrew;/usr/local" -G "Unix Makefiles"`, target `whisper-cli`. ggml is part of the same source tree and license. The YaRN code in `ggml/src/ggml-cpu/ops.cpp` and the embedded Metal kernel `ggml/src/ggml-metal/kernels/rope.metal` carries its own MIT notice: "Copyright (c) 2023 Jeffrey Quesnelle and Bowen Peng"; media-tools.sh appends it to `licenses/whisper.cpp-LICENSE`. whisper-cli also compiles in `examples/miniaudio.h` (public domain or MIT No Attribution) and `examples/stb_vorbis.c` (public domain or MIT), whose licenses ask for no notice. It links Accelerate, Metal, MetalKit, Foundation, CoreFoundation and the system's libc++ and libobjc.
- **Whisper models** are not in the app. The daemon reads them from `~/Library/Application Support/Tape/models` (the download is #17).

## How the daemon finds the tools

`findTool` (`apps/daemon/src/core/media.ts`) takes, in order: `TAPE_FFMPEG` / `TAPE_FFPROBE` / `TAPE_WHISPER` when set; in the release bundles, `Resources/bin/<tool>` (`BIN_DIR` in `layout.ts`); the first match on `PATH`; `/opt/homebrew/bin`, then `/usr/local/bin`. The bundle's own copy wins whatever `PATH` the process got, which matters for the MCP server: agents start it with their own environment. Dev runs from a checkout have no `BIN_DIR` and keep using `PATH` and Homebrew.

## How the app starts the daemon

`Daemon.Launch.pick` in `Sources/Tape/Daemon.swift`:

1. `TapeNode` and `TapeRoot` in `Info.plist` (dev build): `<TapeNode> <TapeRoot>/apps/daemon/src/daemon/main.ts`, cwd `TapeRoot`, `TAPE_ROOT=<TapeRoot>`, PATH prefixed with `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`.
2. Otherwise, when `Resources/bin/node` and `Resources/daemon/main.mjs` exist (release build): `Resources/bin/node Resources/daemon/main.mjs`, cwd `Resources`, no `TAPE_ROOT`, PATH prefixed with `Resources/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`.
3. Otherwise the menu shows an error.

## What the bundled daemon does differently

- `/api/health` has no `checkout`, so the menu shows no "Running <branch>" row.
- Before it listens, when the port is free, it copies `Resources/extension` to `<TAPE_HOME>/extension` (`~/Library/Application Support/Tape/extension`, the folder the browser loads unpacked) when that copy's `version.json` has a different hash. The extension then reloads itself on the daemon's next hello, so an app update updates the extension.
- "Connect agent" registers `/bin/sh <TAPE_HOME>/bin/tape-mcp` (`~/Library/Application Support/Tape/bin/tape-mcp`), never a path inside the app. See [MCP launcher](#mcp-launcher).

## MCP launcher

Agents run `~/Library/Application Support/Tape/bin/tape-mcp`, a shell script that `exec`s the current Tape's Node and MCP entry: `Resources/bin/node Resources/daemon/mcp.mjs` in the release app, `<TapeNode> <TapeRoot>/apps/daemon/src/mcp/main.ts` in the dev build (`apps/daemon/src/daemon/launcher.ts`).

- Agents run it as `/bin/sh <launcher>`: the path has a space, and Cursor splits a command without args on spaces.
- The daemon rewrites it as soon as it holds the port, so moving or replacing Tape.app and opening it again repoints every agent without registering again. Connect Agent… → **Add** also writes it before it registers the path.
- A checkout daemon started by hand (no `TAPE_ROOT` from the app, no `TAPE_HOME` of its own) leaves an existing launcher alone (it only creates a missing one), at start and on **Add**, so agents never end up on a stray worktree.
- A daemon with its own `TAPE_HOME`, `TAPE_PORT` or `TAPE_URL` writes them into the launcher as defaults, so the MCP server reads that library; an agent's own values win.
- Connect Agent… shows a registration of anything else (an older Tape's Node and `mcp.mjs` or `main.ts`) as stale and offers **Update**.
- Until the moved app is opened once, the launcher still points at the old location and tells the agent to open Tape.app. If a daemon from the old location still holds :47823 (crash, force quit; see Known gaps), the moved app reuses it and the launcher is repaired only once that daemon stops.

## For the next sub-issues

- **Known gaps**: `bin/node` sits in `Resources`, as #15 asked; Apple expects helper executables in `Contents/MacOS` or `Contents/Helpers`, so check that before notarization (#20). Whether a downloaded (quarantined) app may run `bin/node` after **Open Anyway** is untested.

## Updates

Release builds update themselves with [Sparkle 2](https://sparkle-project.org) (`Sources/Tape/Updates.swift`). Dev builds (`TapeRoot` in `Info.plist`) have no feed and never start it.

- **When**: a background check once a day (Sparkle's schedule, turned on at every launch, so it never asks), and **Check for Updates…** in the menu. A background check that finds an update makes that item read **Update Available…**; the window can open behind other apps, since Tape lives in the menu bar, and it does not open at all during a recording.
- **Not during a recording** (`UpdateGate`): a check that falls in a recording is refused and runs when the recording stops; **Install and Relaunch** waits for the end of a recording and then for the daemon to finish processing (`/api/health` `processing` is 0, at most 30 minutes), because Sparkle replaces the bundle whose ffprobe, ffmpeg and whisper-cli that processing runs; the menu item is disabled while recording; once the relaunch is under way, no recording starts (until Sparkle ends the session without quitting, as after a failed install).
- **The daemon after an update**: quitting stops the daemon the app started. At launch, the new app replaces a daemon that still answers if it is a bundled one (no `checkout` in `/api/health`) of another `version` (`Daemon.outdated`), as soon as that daemon is idle: it sends `POST /api/shutdown`, which the daemon refuses during a recording, waits up to 10 s for the port to free, then starts its own. When that fails (a recording, or a daemon too old to know the request), the menu says so and the next menu open or recording tries again. The old daemon stops listening at once and finishes any processing before it exits. Only until the first handoff succeeds or finds nothing to replace: later, another copy of another version may be running, and the two would keep stopping each other's daemon. That covers a daemon left by a crash or a force quit. The new daemon copies the new extension before it listens. A dev build never replaces a daemon.
- **Feed**: `https://github.com/hubertbodek/tape/releases/latest/download/appcast.xml` (`SPARKLE_FEED_URL` in `build.sh`). GitHub serves `releases/latest` from the newest published release only, so the appcast attached to a draft reaches nobody until the draft is published. Each release's appcast lists that release alone; Sparkle needs only the newest. A fork's builds read this repository's feed and reject its updates (another key) until the fork changes `SPARKLE_FEED_URL` and `SPARKLE_PUBLIC_KEY`.
- **Workflow**: the `appcast` job (macOS, no npm) signs the DMG with Sparkle's `sign_update` (pinned `SPARKLE_VERSION` / `SPARKLE_SHA256` in `release.yml`, the same release as `Package.swift`), and `scripts/appcast.mts` writes `appcast.xml` with the CHANGELOG notes. It fails unless the signature verifies against `SUPublicEDKey` in the DMG's app. The release job attaches `appcast.xml` to the draft; "Run workflow" leaves it as the `appcast-<version>` artifact.
- **Trust**: Sparkle installs an update when its EdDSA signature verifies with the public key of the installed app (checked before it mounts the DMG: `SUVerifyUpdateBeforeExtraction`), and the new app's code signature is valid. Nothing in this changes once builds are notarized (#20).

### EdDSA key

- Public key: `SPARKLE_PUBLIC_KEY` in `build.sh` (`svy0Tbxwf+uBL/X63blPE/IBl2pRy/QYL3kLMxPWtys=`).
- Private key: the GitHub secret `TAPE_SPARKLE_ED_KEY` (base64 of the 32-byte Ed25519 seed, the format of Sparkle's `generate_keys -x`). The only other copy is next to the signing identity: `~/Library/Application Support/tape-release-signing/sparkle-ed25519-private-key` (and `sparkle-ed25519-public-key`). Never commit it.
- To restore the secret: `gh secret set TAPE_SPARKLE_ED_KEY < "$HOME/Library/Application Support/tape-release-signing/sparkle-ed25519-private-key"`.
- Losing it means installed apps take no further update: testers then download the next version by hand. Replacing it: a new key pair, both places above, and `SPARKLE_PUBLIC_KEY`; apps with the old key reject updates signed with the new one, so say so in the release notes.

## Verifying a release build

`build.sh --release` checks the signature (`codesign --verify --strict --deep`, which covers Sparkle.framework) and unregisters the copy from Launch Services, since it has the installed app's bundle ID and `tape://` scheme.

Do not launch the release app on a Mac where Tape already runs: it uses port 47823 and the default library. Run its daemon isolated with the verify-tape skill instead:

```sh
apps/macos/build.sh --release
S=.agents/skills/verify-tape/scripts
RUN=$(TAPE_VERIFY_APP=dist/Tape.app $S/launch.sh)
node $S/journey.ts "$RUN"
$S/cleanup.sh "$RUN"
```

`launch.sh` copies the app into the run, outside the repo, and starts the bundled Node with a PATH that has no checkout and no Homebrew, inside a `sandbox-exec` profile that cannot read `/opt/homebrew` or `/usr/local`. The journey runs the MCP server in the same sandbox, so poster, frames and transcript can only come from the app's own ffmpeg, ffprobe and whisper-cli. Opening the release app on a fresh user account (recording through ScreenCaptureKit, the menu, the window) is a human step.

## Version

The root `package.json` holds Tape's version. `npm run version:set -- <x.y.z>` writes it into the other `package.json` files, `package-lock.json` and `apps/extension/manifest.json`; `build.sh` reads it for `Info.plist`, the MCP server reads `apps/daemon/package.json`. `npm run version:check` (also in CI) fails when any of them differs. Versions are three numbers: Chrome's manifest takes no pre-release suffix.

## Cutting a release

`.github/workflows/release.yml` runs on a pushed tag `v<version>`:

1. Checks that the tag is `v` + the version in every file and that `CHANGELOG.md` has a `## [<version>]` section.
2. Runs `build.sh --release` with the release identity, checks the designated requirements of the app and of `bin/ffmpeg`, `bin/ffprobe` and `bin/whisper-cli`, packs `Tape-<version>.dmg` (Tape.app and a link to /Applications), adds the FFmpeg source tarball the tools were built from (LGPL; the app's `licenses/ffmpeg-NOTICE.txt` points to it) and `SHA256SUMS`, and uploads them as a workflow artifact.
   - Cache: only the checksum-pinned downloads, `~/Library/Caches/Tape/node` and `~/Library/Caches/Tape/media-tools/src`, keyed on `build.sh` and `media-tools.sh`. The workflow never restores compiled media tools: the job signs them, and a cached binary cannot be checked against a pin, so every run compiles ffmpeg and whisper-cli on the runner with its preinstalled cmake (about 5 minutes for the build job).
3. Creates a **draft** GitHub Release for the tag with the DMG, the FFmpeg source, `SHA256SUMS` and the changelog section as notes. Re-running the workflow refreshes the same draft; a published release is never touched.

To release:

1. In a PR: `npm run version:set -- 0.2.0` (skip when the version is already the one to release), and in `CHANGELOG.md` rename `## [Unreleased]` to `## [0.2.0] - <date>` above a new empty `## [Unreleased]`.
2. After it merges, tag the merge commit: `git tag v0.2.0 <commit> && git push origin v0.2.0`.
3. Check the draft on GitHub Releases and publish it: the release job passed, the DMG, `ffmpeg-<version>.tar.xz`, `SHA256SUMS` and `appcast.xml` are attached, `shasum -a 256 -c SHA256SUMS` passes on the downloaded files, and the notes read right. Publishing is what offers the update to installed apps (within a day, or at once from **Check for Updates…**).

A wrong tag leaves at most a draft: `gh release delete v0.2.0 --cleanup-tag` removes both. When the version check failed, there is no draft; remove the tag with `git push --delete origin v0.2.0`. Either way, also `git tag -d v0.2.0`, or a later `git push --tags` brings it back.

**Run workflow** on the Actions tab (`workflow_dispatch`) builds the DMG as a workflow artifact without a release, from any branch that has the workflow.

## Signing identity

Releases are signed with one self-signed certificate, **Tape Release Signing** (SHA-1 `FDE0632D94E9954454DCD749F58E9D7D4D592FEC`, valid until 2046). No Apple Developer ID exists yet (#20), so testers allow the app once per version under System Settings → Privacy & Security → **Open Anyway** (README → Install).

macOS ties Microphone and Screen Recording grants to the app's designated requirement, `identifier "app.tape.recorder" and certificate leaf = H"<SHA-1>"`. Every release signed with this certificate keeps the testers' permissions; a new certificate, or a new bundle ID, makes every tester grant them again. The dev build (Tape Local Signing) has the same bundle ID and another certificate, so switching between a dev and a release Tape on one Mac asks for the permissions again.

- GitHub secrets: `TAPE_SIGNING_P12` (the identity as base64 PKCS#12) and `TAPE_SIGNING_P12_PASSWORD`. The workflow imports them into a temporary keychain and fails when the certificate is not the SHA-1 pinned in `release.yml` (`SIGNING_SHA1`).
- The only other copy is on the maintainer's Mac, outside the repo: `~/Library/Application Support/tape-release-signing/` (`tape-release-signing.p12`, `p12-password`, `certificate.pem`). Never commit it.
- To restore the secrets from that copy:

  ```sh
  D="$HOME/Library/Application Support/tape-release-signing"
  base64 -i "$D/tape-release-signing.p12" | tr -d '\n' | gh secret set TAPE_SIGNING_P12
  gh secret set TAPE_SIGNING_P12_PASSWORD < "$D/p12-password"
  ```

- Replacing the certificate (lost or leaked key): generate one like `signing.sh` does, set both secrets, update `SIGNING_SHA1` in `release.yml` and this section, and say in the release notes that testers must grant the permissions again.
