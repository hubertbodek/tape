# Release Tape.app

`apps/macos/build.sh --release [dest-dir]` builds a Tape.app that runs without the repo, Homebrew or `TapeRoot`. It writes `dest-dir/Tape.app` (default `<repo>/dist/Tape.app`) and installs nothing. It needs Apple silicon, `bun install` in the repo, the Xcode command line tools and cmake (for the media tools, below).

The dev build (`build.sh`, `bun run tape:use`) is unchanged: it writes `TapeNode` and `TapeRoot` into `Info.plist` and runs the daemon from the checkout.

## Layout

```
Tape.app/Contents/
  Info.plist                no TapeNode / TapeRoot / TapeBuildHash; SUFeedURL and SUPublicEDKey (Updates)
  MacOS/Tape                the Swift app
  Frameworks/
    Sparkle.framework       auto-updates (in dev builds too, where it never starts), without its XPC services
  Helpers/
    node                   Node (official darwin-arm64 build)
    ffmpeg, ffprobe         FFmpeg, LGPL build (media-tools.sh)
    whisper-cli            whisper.cpp with Metal (media-tools.sh)
  Resources/
    AppIcon.icns
    licenses/               THIRD_PARTY_NOTICES.md (every bundled component), Tape-LICENSE,
                            node-LICENSE, ffmpeg-COPYING.LGPLv2.1, ffmpeg-LICENSE.md,
                            ffmpeg-NOTICE.txt, whisper.cpp-LICENSE, Sparkle-LICENSE, media-tools.sh (the recipe)
    daemon/main.mjs         the daemon, bundled with its dependencies (esbuild)
    daemon/mcp.mjs          the stdio MCP server, bundled the same way
    ui/                     the built apps/ui (index.html, assets/), built straight into the bundle
    extension/              apps/extension without dotfiles or version.json
```

- **Node** is pinned in `build.sh` (`NODE_VERSION`, `NODE_SHA256`). The script downloads the tarball into `~/Library/Caches/Tape/node` and checks it against the pinned SHA-256 and the line in nodejs.org's `SHASUMS256.txt`. To bump Node, change both values together.
- **Bundles** come from `apps/daemon/scripts/bundle.ts`. It defines `TAPE_RELEASE`, so `apps/daemon/src/core/layout.ts` resolves the UI, extension and MCP server relative to `Resources/` (one level above `daemon/`) instead of the checkout.
- **Media tools** come from `apps/macos/media-tools.sh` (next section). `build.sh` copies them from its cache.
- **Signing** uses the local identity from `signing.sh` by default. The release workflow passes its identity in `TAPE_SIGN_IDENTITY`. The self-signed build keeps Node's upstream signature. A Developer ID build signs Node and the media tools with the app's identity and the identifiers `app.tape.recorder.<tool>`. Both builds sign Sparkle's `Autoupdate`, `Updater.app` and framework before signing Tape.app. See [Developer ID and notarization](#developer-id-and-notarization).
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

- **FFmpeg** is built unmodified with `--cc=clang --arch=arm64 --target-os=darwin --extra-cflags=-mmacosx-version-min=15.0 --extra-ldflags=-mmacosx-version-min=15.0 --disable-autodetect --pkg-config=false --enable-zlib --disable-doc --disable-debug --disable-ffplay --disable-network --disable-devices --disable-protocols --enable-protocol=file,pipe --disable-encoders --enable-encoder=mjpeg,pcm_s16le,rawvideo --disable-muxers --enable-muxer=image2,image2pipe,wav,rawvideo`. There is no `--enable-gpl`, `--enable-version3` or `--enable-nonfree`. All decoders, demuxers and filters stay in; the daemon only reads videos (probe, JPEG frames, 16 kHz WAV for whisper, small raw grayscale frames for the visual-change keyframes in `screen.ts`). The app ships `licenses/ffmpeg-NOTICE.txt` (source URL, SHA-256, this line, and the Independent JPEG Group acknowledgment that FFmpeg's JPEG DCT code asks for) and `licenses/media-tools.sh`, the exact recipe. ffmpeg and ffprobe link the system's zlib, CoreFoundation, CoreVideo and CoreMedia.
- **whisper.cpp** is built unmodified with `-DCMAKE_BUILD_TYPE=Release -DCMAKE_OSX_ARCHITECTURES=arm64 -DCMAKE_OSX_DEPLOYMENT_TARGET=15.0 -DWHISPER_BUILD_IS_DEV=OFF -DBUILD_SHARED_LIBS=OFF -DGGML_NATIVE=OFF -DGGML_OPENMP=OFF -DGGML_METAL=ON -DGGML_METAL_EMBED_LIBRARY=ON -DGGML_BLAS=ON -DGGML_ACCELERATE=ON -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=OFF -DWHISPER_SDL2=OFF -DWHISPER_CURL=OFF -DWHISPER_COREML=OFF -DWHISPER_COMMON_FFMPEG=OFF -DGGML_LLAMAFILE=OFF -DGGML_CPU_KLEIDIAI=OFF "-DCMAKE_IGNORE_PREFIX_PATH=/opt/homebrew;/usr/local" -G "Unix Makefiles"`, target `whisper-cli`. ggml is part of the same source tree and license. The YaRN code in `ggml/src/ggml-cpu/ops.cpp` and the embedded Metal kernel `ggml/src/ggml-metal/kernels/rope.metal` carries its own MIT notice: "Copyright (c) 2023 Jeffrey Quesnelle and Bowen Peng"; media-tools.sh appends it to `licenses/whisper.cpp-LICENSE`. whisper-cli also compiles in `examples/miniaudio.h` (public domain or MIT No Attribution) and `examples/stb_vorbis.c` (public domain or MIT), whose licenses ask for no notice. It links Accelerate, Metal, MetalKit, Foundation, CoreFoundation and the system's libc++ and libobjc.
- **Whisper models** are not in the app. The daemon reads them from `~/Library/Application Support/Tape/models` (the download is #17).

## How the daemon finds the tools

`findTool` (`apps/daemon/src/core/media.ts`) takes, in order: `TAPE_FFMPEG` / `TAPE_FFPROBE` / `TAPE_WHISPER` when set; in the release bundles, `Contents/Helpers/<tool>` (`BIN_DIR` in `layout.ts`); the first match on `PATH`; `/opt/homebrew/bin`, then `/usr/local/bin`. The bundle's own copy wins whatever `PATH` the process got, which matters for the MCP server: agents start it with their own environment. Dev runs from a checkout have no `BIN_DIR` and keep using `PATH` and Homebrew.

## How the app starts the daemon

`Daemon.Launch.pick` in `Sources/Tape/Daemon.swift`:

1. `TapeNode` and `TapeRoot` in `Info.plist` (dev build): `<TapeNode> <TapeRoot>/apps/daemon/src/daemon/main.ts`, cwd `TapeRoot`, `TAPE_ROOT=<TapeRoot>`, PATH prefixed with `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`.
2. Otherwise, when `Contents/Helpers/node` and `Resources/daemon/main.mjs` exist (release build): `Helpers/node Resources/daemon/main.mjs`, cwd `Resources`, no `TAPE_ROOT`, PATH prefixed with `Contents/Helpers:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`.
3. Otherwise the menu shows an error.

## What the bundled daemon does differently

- `/api/health` has no `checkout`, so the menu shows no "Running <branch>" row.
- Before it listens, when the port is free, it copies `Resources/extension` to `<TAPE_HOME>/extension` (`~/Library/Application Support/Tape/extension`, the folder the browser loads unpacked) when that copy's `version.json` has a different hash. The extension then reloads itself on the daemon's next hello, so an app update updates the extension.
- "Connect agent" registers `/bin/sh <TAPE_HOME>/bin/tape-mcp` (`~/Library/Application Support/Tape/bin/tape-mcp`), never a path inside the app. See [MCP launcher](#mcp-launcher).

## MCP launcher

Agents run `~/Library/Application Support/Tape/bin/tape-mcp`, a shell script that `exec`s the current Tape's Node and MCP entry: `Helpers/node Resources/daemon/mcp.mjs` in the release app, `<TapeNode> <TapeRoot>/apps/daemon/src/mcp/main.ts` in the dev build (`apps/daemon/src/daemon/launcher.ts`).

- Agents run it as `/bin/sh <launcher>`: the path has a space, and Cursor splits a command without args on spaces.
- The daemon rewrites it as soon as it holds the port, so moving or replacing Tape.app and opening it again repoints every agent without registering again. Connect Agent… → **Add** also writes it before it registers the path.
- A checkout daemon started by hand (no `TAPE_ROOT` from the app, no `TAPE_HOME` of its own) leaves an existing launcher alone (it only creates a missing one), at start and on **Add**, so agents never end up on a stray worktree.
- A daemon with its own `TAPE_HOME`, `TAPE_PORT` or `TAPE_URL` writes them into the launcher as defaults, so the MCP server reads that library; an agent's own values win.
- Connect Agent… shows a registration of anything else (an older Tape's Node and `mcp.mjs` or `main.ts`) as stale and offers **Update**.
- Until the moved app is opened once, the launcher still points at the old location and tells the agent to open Tape.app. If a daemon from the old location still holds :47823 (crash, force quit; see Known gaps), the moved app reuses it and the launcher is repaired only once that daemon stops.

## Known gaps

The standalone executables live in `Contents/Helpers` so code signing seals them as nested code. `Contents/Resources` holds the JavaScript bundles and other data. Launching the quarantined app and its Node child on a clean Mac still needs a manual check. [Apple's bundle layout](https://developer.apple.com/documentation/bundleresources/placing-content-in-a-bundle).

## Updates

Release builds update themselves with [Sparkle 2](https://sparkle-project.org) (`Sources/Tape/Updates.swift`). Dev builds (`TapeRoot` in `Info.plist`) have no feed and never start it.

- **When**: a background check once a day (Sparkle's schedule, turned on at every launch, so it never asks), and **Check for Updates…** in the menu. A background check that finds an update makes that item read **Update Available…**; the window can open behind other apps, since Tape lives in the menu bar, and it does not open at all during a recording.
- **Not during a recording** (`UpdateGate`): a check that falls in a recording is refused and runs when the recording stops; **Install and Relaunch** waits for the end of a recording and then for the daemon to finish processing (`/api/health` `processing` is 0, at most 30 minutes), because Sparkle replaces the bundle whose ffprobe, ffmpeg and whisper-cli that processing runs; the menu item is disabled while recording; once the relaunch is under way, no recording starts (until Sparkle ends the session without quitting, as after a failed install).
- **The daemon after an update**: quitting stops the daemon the app started. At launch, the new app replaces a daemon that still answers if it is a bundled one (no `checkout` in `/api/health`) of another `version` (`Daemon.outdated`), as soon as that daemon is idle: it sends `POST /api/shutdown`, which the daemon refuses during a recording, waits up to 10 s for the port to free, then starts its own. When that fails (a recording, or a daemon too old to know the request), the menu says so and the next menu open or recording tries again. The old daemon stops listening at once and finishes any processing before it exits. Only until the first handoff succeeds or finds nothing to replace: later, another copy of another version may be running, and the two would keep stopping each other's daemon. That covers a daemon left by a crash or a force quit. The new daemon copies the new extension before it listens. A dev build never replaces a daemon.
- **Feed**: `https://github.com/hubertbodek/tape/releases/latest/download/appcast.xml` (`SPARKLE_FEED_URL` in `build.sh`). GitHub serves `releases/latest` from the newest published release only, so the appcast attached to a draft reaches nobody until the draft is published. Each release's appcast lists that release alone; Sparkle needs only the newest. A fork's builds read this repository's feed and reject its updates (another key) until the fork changes `SPARKLE_FEED_URL` and `SPARKLE_PUBLIC_KEY`.
- **Workflow**: the `appcast` job (macOS, no npm) signs the DMG with Sparkle's `sign_update` (pinned `SPARKLE_VERSION` / `SPARKLE_SHA256` in `release.yml`, the same release as `Package.swift`), and `scripts/appcast.mts` writes `appcast.xml` with the CHANGELOG notes. It fails unless the signature verifies against `SUPublicEDKey` in the DMG's app. The release job attaches `appcast.xml` to the draft; "Run workflow" leaves it as the `appcast-<version>` artifact.
- **Trust**: Sparkle installs an update when its EdDSA signature verifies with the public key of the installed app (checked before it mounts the DMG: `SUVerifyUpdateBeforeExtraction`), and the new app's code signature is valid. Keep the EdDSA key when switching to Developer ID and test the transition before publishing (see [Developer ID and notarization](#developer-id-and-notarization)).

### EdDSA key

- Public key: `SPARKLE_PUBLIC_KEY` in `build.sh` (`svy0Tbxwf+uBL/X63blPE/IBl2pRy/QYL3kLMxPWtys=`).
- Private key: the GitHub secret `TAPE_SPARKLE_ED_KEY` (base64 of the 32-byte Ed25519 seed, the format of Sparkle's `generate_keys -x`). The only other copy is next to the signing identity: `~/Library/Application Support/tape-release-signing/sparkle-ed25519-private-key` (and `sparkle-ed25519-public-key`). Never commit it.
- To restore the secret: `gh secret set TAPE_SPARKLE_ED_KEY < "$HOME/Library/Application Support/tape-release-signing/sparkle-ed25519-private-key"`.
- Losing it means installed apps take no further update: testers then download the next version by hand. Replacing it: a new key pair, both places above, and `SPARKLE_PUBLIC_KEY`; apps with the old key reject updates signed with the new one, so say so in the release notes.

## Verifying a release build

`build.sh --release` checks the signature (`codesign --verify --strict --deep`, which covers Sparkle.framework) and unregisters the copy from Launch Services, since it has the installed app's bundle ID and `tape://` scheme.

Do not launch the release app on a Mac where Tape already runs: it uses port 47823 and the default library. Run its daemon isolated with the verify-tape skill instead:

```sh
TAPE_SIGN_IDENTITY=- TAPE_HARDENED_RUNTIME=1 apps/macos/build.sh --release
S=.agents/skills/verify-tape/scripts
RUN=$(TAPE_VERIFY_APP=dist/Tape.app $S/launch.sh)
$S/doctor.sh "$RUN"
node $S/journey.ts "$RUN"
$S/cleanup.sh "$RUN"
```

`launch.sh` copies the app into the run, outside the repo, and starts the bundled Node with a PATH that has no checkout and no Homebrew, inside a `sandbox-exec` profile that cannot read `/opt/homebrew` or `/usr/local`. The journey runs the MCP server in the same sandbox, so poster, frames and transcript can only come from the app's own ffmpeg, ffprobe and whisper-cli. The journey also checks that V8 compiles a function and that whisper-cli selects its Metal backend. The ad hoc build uses the same hardened runtime flags and entitlements as a Developer ID build, with no secure timestamp. Opening the release app on a fresh user account and exercising ScreenCaptureKit, the menu and the window are manual checks.

## Version

The root `package.json` holds Tape's version. `bun run version:set -- <x.y.z>` writes it into the other `package.json` files, `bun.lock` and `apps/extension/manifest.json`; `build.sh` reads it for `Info.plist`, the MCP server reads `apps/daemon/package.json`. `bun run version:check` (also in CI) fails when any of them differs. Versions are three numbers: Chrome's manifest takes no pre-release suffix.

## Cutting a release

`.github/workflows/release.yml` runs on a pushed tag `v<version>`:

1. Checks that the tag is `v` + the version in every file and that `CHANGELOG.md` has a `## [<version>]` section.
2. Builds an ad hoc Tape.app and archives it with the notes and the matching FFmpeg source tarball (LGPL). The build job has no signing credentials.
   - Cache: only the checksum-pinned downloads, `~/Library/Caches/Tape/node` and `~/Library/Caches/Tape/media-tools/src`, keyed on `build.sh` and `media-tools.sh`. The workflow never restores compiled media tools: the release signs them, and a cached binary cannot be checked against a pin, so every run compiles ffmpeg and whisper-cli on the runner with its preinstalled cmake (about 5 minutes for the build job).
3. Signs and verifies the app on a fresh runner that runs no npm packages, then packs `Tape-<version>.dmg` with Tape.app and a link to `/Applications`. With Developer ID configured, it notarizes and staples Tape.app before packing, then signs, notarizes and staples the DMG. It calculates `SHA256SUMS` after those steps and uploads the DMG and the FFmpeg source.
4. Signs the final DMG with Sparkle's EdDSA key and generates `appcast.xml` on a separate runner.
5. Creates a **draft** GitHub Release for the tag with the DMG, the FFmpeg source, `SHA256SUMS`, `appcast.xml` and the changelog section as notes. A rerun refreshes the same draft. Published releases are immutable to the workflow.

To release:

1. In a PR: `bun run version:set -- 0.2.0` (skip when the version is already the one to release), and in `CHANGELOG.md` rename `## [Unreleased]` to `## [0.2.0] - <date>` above a new empty `## [Unreleased]`.
2. After it merges, tag the merge commit: `git tag v0.2.0 <commit> && git push origin v0.2.0`.
3. Check the draft on GitHub Releases and publish it: the release job passed, the DMG, `ffmpeg-<version>.tar.xz`, `SHA256SUMS` and `appcast.xml` are attached, `shasum -a 256 -c SHA256SUMS` passes on the downloaded files, and the notes read right. Publishing is what offers the update to installed apps (within a day, or at once from **Check for Updates…**), and it deploys the website again so its **Download for macOS** button fetches the new DMG.

A wrong tag leaves at most a draft: `gh release delete v0.2.0 --cleanup-tag` removes both. When the version check failed, there is no draft; remove the tag with `git push --delete origin v0.2.0`. Either way, also `git tag -d v0.2.0`, or a later `git push --tags` brings it back.

**Run workflow** on the Actions tab (`workflow_dispatch`) builds the DMG and appcast as artifacts without a release. GitHub shows that button once the workflow is on the default branch. After the workflow has run once, `gh workflow run release.yml --ref <branch>` can dispatch it on a branch.

## Signing identity

Until the Developer ID secrets are set, releases are signed with the self-signed certificate **Tape Release Signing** (SHA-1 `FDE0632D94E9954454DCD749F58E9D7D4D592FEC`, valid until 2046). No Apple Developer ID exists yet (#20), so testers allow the app once per version under System Settings → Privacy & Security → **Open Anyway** (README → Install).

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

## Developer ID and notarization

Once the Apple Developer Program account is available, export one **Developer ID Application** identity with its private key as a password-protected `.p12`. Include the Developer ID intermediate certificate in the export so the runner can build the Apple trust chain. Create an App Store Connect **team** API key for the same team, with the Developer role. The issuer ID is the UUID from App Store Connect. Keep the `.p8` and `.p12` outside the checkout. [Apple's notarization setup](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow).

The identity can also be made without a Mac, with OpenSSL. Keep the directory private (`chmod 700`), outside the checkout:

```sh
openssl genrsa -out developer-id.key 2048
openssl req -new -key developer-id.key -out developer-id.csr -subj "/CN=Tape Developer ID/C=PL"
# Upload developer-id.csr at developer.apple.com → Certificates → + → Developer ID Application (G2 Sub-CA),
# download developerID_application.cer next to it, then:
curl -fsSLO https://www.apple.com/certificateauthority/DeveloperIDG2CA.cer
openssl x509 -inform DER -in developerID_application.cer -out developer-id.pem
openssl x509 -inform DER -in DeveloperIDG2CA.cer -out developer-id-g2-ca.pem
openssl rand -hex 24 > p12-password
# The older PBE and MAC algorithms are what `security import` reads on every macOS release.
openssl pkcs12 -export -inkey developer-id.key -in developer-id.pem -certfile developer-id-g2-ca.pem \
  -name "Tape Developer ID" -keypbe PBE-SHA1-3DES -certpbe PBE-SHA1-3DES -macalg sha1 \
  -passout file:p12-password -out DeveloperIDApplication.p12
```

The private key never leaves that directory; Apple only sees the CSR. Losing it means revoking the certificate and making a new one (up to five Developer ID Application certificates per team), and permissions are granted again because the designated requirement names the leaf certificate.

From the repository, point `TAPE_CREDENTIALS_DIR` to the directory containing the exported files and add these five repository secrets. `gh` prompts for the password, key ID and issuer ID.

```sh
base64 -i "$TAPE_CREDENTIALS_DIR/DeveloperIDApplication.p12" | tr -d '\n' | gh secret set TAPE_DEVELOPER_ID_P12
gh secret set TAPE_DEVELOPER_ID_P12_PASSWORD
gh secret set TAPE_NOTARY_KEY_ID
gh secret set TAPE_NOTARY_ISSUER_ID
gh secret set TAPE_NOTARY_KEY < "$TAPE_CREDENTIALS_DIR/AuthKey_<KEY_ID>.p8"
```

All five secrets enable Developer ID signing and notarization. With none set, the existing self-signed release path runs. A partial set fails. Keep `TAPE_SPARKLE_ED_KEY` and the app's `SUPublicEDKey` for the switch.

`build.sh --release` enables hardened runtime and uses Apple's timestamp service when `TAPE_SIGN_IDENTITY` names a Developer ID Application certificate by its SHA-1 or exact name. The release workflow uses the same `sign-bundle.sh` on the signing runner. The media tools and Sparkle need no entitlements. Tape and Node each have one, and the signing job checks them in the finished bundle.

- `com.apple.security.device.audio-input` in `Tape.entitlements` allows Tape to record the microphone. Tape still asks the user for Microphone permission. ScreenCaptureKit requests Screen Recording permission through macOS and requires no additional hardened runtime entitlement. [Apple's hardened runtime capabilities](https://developer.apple.com/documentation/xcode/configuring-the-hardened-runtime).
- `com.apple.security.cs.allow-jit` in `Node.entitlements` lets V8 allocate `MAP_JIT` memory. The release journey exercises JIT with that entitlement alone. [Apple's JIT entitlement](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.security.cs.allow-jit).

After adding the secrets, run the workflow or tag the release as above. The app and DMG checks must report `source=Notarized Developer ID`. If you repeat them locally, use `spctl -a -vv Tape.app` and `spctl -a -vv -t open --context context:primary-signature Tape-<version>.dmg`. Issue #20 specifies `-t install` for the DMG. That assessment is for installer packages. [Apple's DMG assessment command](https://developer.apple.com/library/archive/technotes/tn2206/_index.html).

Before publishing the first Developer ID release, download its DMG from the draft on a clean Mac or VM, drag Tape.app to Applications and open it with a double-click. Grant Microphone and Screen Recording and make a recording. The Developer ID signature changes the designated requirement, so existing testers have to grant both permissions again.

Sparkle documents rotating the signing certificate while keeping the EdDSA key for Developer ID builds. Its pinned validator also accepts a correctly EdDSA-signed archive with a different app signature if the new app's signature validates. That suggests the self-signed to Developer ID transition will work with the existing key. Before publishing, verify an installed self-signed release can install and relaunch the Developer ID build through Sparkle on a test Mac with a test feed serving the draft assets. If the upgrade fails, tell testers to install the new DMG manually. [Sparkle's rotation documentation](https://sparkle-project.org/documentation/#rotating-signing-keys), [Sparkle 2.10.1 validator](https://github.com/sparkle-project/Sparkle/blob/2.10.1/Sparkle/SUUpdateValidator.m#L151-L218).

Release note for the first Developer ID build

> Tape now uses Apple Developer ID signing. On your first recording after updating, grant Microphone and Screen Recording access again in System Settings → Privacy & Security.

The README's install steps assume a notarized build. Publishing the release also deploys the site again (`.github/workflows/site.yml`), whose download button then points at the new DMG.
