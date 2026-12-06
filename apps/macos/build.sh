#!/bin/zsh
# Builds Tape.app.
#
#   build.sh [swift-package-dir]   dev build from that apps/macos (default: this one), installed to
#                                  ~/Applications; it runs the daemon from a checkout (below)
#   build.sh --hash [dir]          print the dev build's fingerprint and exit (`tape:use` skips a
#                                  build when the installed app already has it)
#   build.sh --release [dest-dir]  self-contained build with Node, the daemon, the UI, the extension,
#                                  ffmpeg and whisper-cli inside (layout: RELEASE.md), written to
#                                  dest-dir/Tape.app (default: <repo>/dist); installs nothing
#
# The dev build starts the Node daemon from TapeRoot: a stable link that `npm run tape:use` points
# at the live checkout, so switching worktrees needs no rebuild unless the Swift code differs.
# Both are signed with a local identity (signing.sh), so macOS keeps its permissions across builds.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
MODE=dev
case "${1:-}" in
  --hash) MODE=hash; shift ;;
  --release) MODE=release; shift ;;
esac

# Node shipped in the release build: an LTS line, arm64. The checksum is the tarball's line in
# https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt; update both together.
NODE_VERSION=24.23.0
NODE_SHA256=4826b81554389e505b393282725544a0dbf3604701d6a1f3701810632200c017
# Sparkle (release builds only, RELEASE.md → Updates): the appcast of the latest published release,
# never a draft's, and the public half of the EdDSA key in the TAPE_SPARKLE_ED_KEY secret.
SPARKLE_FEED_URL=https://github.com/hubertbodek/tape/releases/latest/download/appcast.xml
SPARKLE_PUBLIC_KEY=svy0Tbxwf+uBL/X63blPE/IBl2pRy/QYL3kLMxPWtys=

if [[ "$MODE" == release ]]; then
  SRC="$HERE"
  REPO="$(cd "$HERE/../.." && pwd)"
  DEST="${${1:-$REPO/dist}:a}" # absolute: the build changes directory before writing it
else
  SRC="$(cd "${1:-$HERE}" && pwd)"
  NODE="${TAPE_NODE:-$(realpath "$(command -v node)")}"
  DEST="${TAPE_APP_DEST:-$HOME/Applications}"
  LINK="${TAPE_ROOT_LINK:-$HOME/Library/Application Support/Tape/checkout}"
fi
# Tape's version: the built checkout's root package.json (scripts/version.mts writes it everywhere else).
VERSION="$(/usr/bin/plutil -extract version raw -o - "$SRC/../../package.json")"
[[ "$VERSION" =~ '^[0-9]+\.[0-9]+\.[0-9]+$' ]] || { echo "error: package.json version '$VERSION' is not x.y.z" >&2; exit 1; }

fingerprint() {
  {
    (cd "$SRC" && find Sources Resources Package.swift -type f ! -name .DS_Store | LC_ALL=C sort | xargs shasum)
    shasum "$HERE/build.sh" "$HERE/signing.sh" | cut -d' ' -f1
    print -r -- "$NODE" "$LINK" "$VERSION"
  } | shasum | cut -c1-12
}
if [[ "$MODE" == hash ]]; then
  fingerprint
  exit 0
fi

if [[ "$MODE" == dev ]]; then
  BUILD_HASH="$(fingerprint)"
  # Built on its own, the app still needs the link; point it at the checkout being built.
  if [[ ! -e "$LINK" ]]; then
    mkdir -p "$(dirname "$LINK")"
    ln -sfn "$(cd "$SRC/../.." && pwd)" "$LINK"
  fi
else
  [[ "$(uname -m)" == arm64 ]] || { echo "error: the release build ships arm64 Node; build it on Apple silicon" >&2; exit 1; }
  [[ -d "$REPO/node_modules/esbuild" ]] || { echo "error: run npm ci in $REPO first" >&2; exit 1; }
  # Only dev builds have TapeRoot: never replace one, wherever it is installed.
  ! /usr/libexec/PlistBuddy -c 'Print :TapeRoot' "$DEST/Tape.app/Contents/Info.plist" >/dev/null 2>&1 ||
    { echo "error: $DEST/Tape.app is a dev build (the installed Tape?); pick another folder" >&2; exit 1; }
fi

# media-tools.sh runs after the cd below: a relative cache folder means one relative to here.
[[ -z "${TAPE_MEDIA_CACHE:-}" ]] || export TAPE_MEDIA_CACHE="${TAPE_MEDIA_CACHE:a}"

IDENTITY="${TAPE_SIGN_IDENTITY:-}"
if [[ -z "$IDENTITY" ]]; then
  IDENTITY="$("$HERE/signing.sh" 2>/dev/null || true)"
  [[ -n "$IDENTITY" ]] || { echo "warning: no local signing identity; signing ad hoc (macOS will ask for permissions again)" >&2; IDENTITY="-"; }
fi

SIGN_FLAGS=()
APP_ENTITLEMENTS=()
NODE_ENTITLEMENTS=()
if [[ "$MODE" == release ]]; then
  # Accept a certificate name or SHA-1, just as codesign does. Only a valid Developer ID
  # Application identity can request a secure timestamp. The local override exercises hardening
  # without Apple credentials.
  IDENTITIES="$(security find-identity -v -p codesigning)"
  if print -r -- "$IDENTITIES" | awk -v identity="$IDENTITY" '
      /"Developer ID Application: / {
        name = $0
        sub(/^[^"]*"/, "", name)
        sub(/".*$/, "", name)
        if (toupper($2) == toupper(identity) || name == identity) found = 1
      }
      END { exit !found }
    '; then
    SIGN_FLAGS=(--options runtime --timestamp)
  elif [[ "${TAPE_HARDENED_RUNTIME:-}" == 1 ]]; then
    SIGN_FLAGS=(--options runtime --timestamp=none)
  fi
  if (( ${#SIGN_FLAGS} )); then
    APP_ENTITLEMENTS=(--entitlements "$HERE/Tape.entitlements")
    NODE_ENTITLEMENTS=(--entitlements "$HERE/Node.entitlements")
  fi
fi

sign() {
  codesign --force --sign "$IDENTITY" "${SIGN_FLAGS[@]}" "$@"
}

cd "$SRC"
swift build -c release
BIN_DIR="$(swift build -c release --show-bin-path)"
BIN="$BIN_DIR/Tape"

# Stage outside the repo: a Tape.app left in a worktree gets registered with Launch Services and
# can end up answering tape:// links instead of the installed one.
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
BUNDLE="$STAGE/Tape.app"
RES="$BUNDLE/Contents/Resources"
mkdir -p "$BUNDLE/Contents/MacOS" "$BUNDLE/Contents/Frameworks" "$RES"
cp "$BIN" "$BUNDLE/Contents/MacOS/Tape"
# Sparkle: the app links it in every build (a dev build never starts it). The SwiftPM copy is signed
# ad hoc, so it gets this build's identity, inside out. Its XPC services are only for sandboxed apps.
ditto "$BIN_DIR/Sparkle.framework" "$BUNDLE/Contents/Frameworks/Sparkle.framework"
SPARKLE="$BUNDLE/Contents/Frameworks/Sparkle.framework"
rm -rf "$SPARKLE/Versions/B/XPCServices" "$SPARKLE/XPCServices"
# Autoupdate's ad hoc identifier carries a hash; Sparkle's own builds name it like this.
sign --identifier org.sparkle-project.Sparkle.Autoupdate "$SPARKLE/Versions/B/Autoupdate"
sign "$SPARKLE/Versions/B/Updater.app"
sign "$SPARKLE"
# Rendered by assets/brand/render-icons.swift.
cp "$SRC/Resources/AppIcon.icns" "$RES/AppIcon.icns"

if [[ "$MODE" == release ]]; then
  # Node: the official build, checked against the pinned checksum and nodejs.org's SHASUMS256.txt.
  # Only the binary and its license ship. Self-signed releases keep Node's upstream signature.
  NODE_TAR="node-v$NODE_VERSION-darwin-arm64.tar.xz"
  CACHE="${TAPE_NODE_CACHE:-$HOME/Library/Caches/Tape/node}"
  mkdir -p "$CACHE"
  if [[ ! -f "$CACHE/$NODE_TAR" || "$(shasum -a 256 "$CACHE/$NODE_TAR" | cut -d' ' -f1)" != "$NODE_SHA256" ]]; then
    LISTED="$(curl -fsSL "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt" | awk -v f="$NODE_TAR" '$2 == f { print $1 }')"
    [[ "$LISTED" == "$NODE_SHA256" ]] || { echo "error: nodejs.org lists ${LISTED:-no checksum} for $NODE_TAR, not the pinned $NODE_SHA256" >&2; exit 1; }
    # Checked before it replaces the cached copy, which another build may be reading.
    curl -fsSL -o "$STAGE/$NODE_TAR" "https://nodejs.org/dist/v$NODE_VERSION/$NODE_TAR"
    GOT="$(shasum -a 256 "$STAGE/$NODE_TAR" | cut -d' ' -f1)"
    [[ "$GOT" == "$NODE_SHA256" ]] || { echo "error: downloaded $NODE_TAR has checksum $GOT, expected $NODE_SHA256" >&2; exit 1; }
    cp "$STAGE/$NODE_TAR" "$CACHE/$NODE_TAR.$$"
    mv -f "$CACHE/$NODE_TAR.$$" "$CACHE/$NODE_TAR"
  fi
  GOT="$(shasum -a 256 "$CACHE/$NODE_TAR" | cut -d' ' -f1)"
  [[ "$GOT" == "$NODE_SHA256" ]] || { echo "error: $CACHE/$NODE_TAR has checksum $GOT, expected $NODE_SHA256" >&2; exit 1; }
  HELPERS="$BUNDLE/Contents/Helpers"
  mkdir -p "$STAGE/node" "$HELPERS" "$RES/licenses"
  tar -xJf "$CACHE/$NODE_TAR" -C "$STAGE/node" --strip-components 1 "node-v$NODE_VERSION-darwin-arm64/bin/node" "node-v$NODE_VERSION-darwin-arm64/LICENSE"
  cp "$STAGE/node/bin/node" "$HELPERS/node"
  if (( ${#NODE_ENTITLEMENTS} )); then
    sign --identifier app.tape.recorder.node "${NODE_ENTITLEMENTS[@]}" "$HELPERS/node"
  fi
  cp "$STAGE/node/LICENSE" "$RES/licenses/node-LICENSE"

  # ffmpeg, ffprobe and whisper-cli: built from pinned sources by media-tools.sh (cached after the
  # first build), signed with the app's identity. The daemon prefers them to anything on PATH.
  MEDIA="$("$HERE/media-tools.sh")"
  for t in ffmpeg ffprobe whisper-cli; do
    cp "$MEDIA/bin/$t" "$HELPERS/$t"
    sign --identifier "app.tape.recorder.$t" "$HELPERS/$t"
  done
  cp "$MEDIA"/licenses/* "$RES/licenses/"
  # MIT and the OFL ask for their notices to travel with every copy: the npm packages bundled into
  # daemon/*.mjs and ui/ (fonts included) are listed in THIRD_PARTY_NOTICES.md, Tape's own in LICENSE.
  cp "$REPO/THIRD_PARTY_NOTICES.md" "$RES/licenses/THIRD_PARTY_NOTICES.md"
  cp "$REPO/LICENSE" "$RES/licenses/Tape-LICENSE"
  # Sparkle's license (with the notices for the code it includes), from the SwiftPM binary artifact.
  cp "$HERE/.build/artifacts/sparkle/Sparkle/LICENSE" "$RES/licenses/Sparkle-LICENSE"

  node "$REPO/apps/daemon/scripts/bundle.ts" "$RES/daemon"
  # Straight into the bundle: the checkout's apps/ui/dist may be what the running Tape serves.
  (cd "$REPO" && npm run build -w @tape/ui --silent -- --outDir "$RES/ui" --emptyOutDir >/dev/null)
  # The same files the daemon fingerprints and syncs (apps/daemon/src/core/checkout.ts): no dotfiles, no stamp.
  rsync -a --exclude '.*' --exclude '/version.json' "$REPO/apps/extension/" "$RES/extension/"

  DEV_KEYS=""
  # SUVerifyUpdateBeforeExtraction: check the DMG's EdDSA signature before mounting it.
  SPARKLE_KEYS="  <key>SUFeedURL</key><string>$SPARKLE_FEED_URL</string>
  <key>SUPublicEDKey</key><string>$SPARKLE_PUBLIC_KEY</string>
  <key>SUVerifyUpdateBeforeExtraction</key><true/>"
else
  SPARKLE_KEYS=""
  DEV_KEYS="  <key>TapeNode</key><string>$NODE</string>
  <key>TapeRoot</key><string>$LINK</string>
  <key>TapeBuildHash</key><string>$BUILD_HASH</string>"
fi

cat > "$BUNDLE/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>app.tape.recorder</string>
  <key>CFBundleName</key><string>Tape</string>
  <key>CFBundleDisplayName</key><string>Tape</string>
  <key>CFBundleExecutable</key><string>Tape</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundleShortVersionString</key><string>$VERSION</string>
  <key>CFBundleVersion</key><string>$VERSION</string>
  <key>LSMinimumSystemVersion</key><string>15.0</string>
  <key>LSUIElement</key><true/>
  <key>NSMicrophoneUsageDescription</key><string>Tape records your voice so agents can read what you meant.</string>
  <key>CFBundleURLTypes</key>
  <array><dict><key>CFBundleURLName</key><string>Tape</string><key>CFBundleURLSchemes</key><array><string>tape</string></array></dict></array>
$DEV_KEYS
$SPARKLE_KEYS
</dict>
</plist>
PLIST

sign --identifier app.tape.recorder "${APP_ENTITLEMENTS[@]}" "$BUNDLE"

mkdir -p "$DEST"
rm -rf "$DEST/Tape.app"
ditto "$BUNDLE" "$DEST/Tape.app"
if [[ "$MODE" == release ]]; then
  codesign --verify --strict --deep "$DEST/Tape.app"
  # Same bundle ID and URL scheme as the installed app: keep this copy from answering tape:// links.
  /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -u "$DEST/Tape.app" 2>/dev/null || true
  echo "Built $DEST/Tape.app (release $VERSION, node v$NODE_VERSION, signed: ${IDENTITY:0:8})"
else
  echo "Installed $DEST/Tape.app (build $BUILD_HASH, node: $NODE, repo: $LINK, signed: ${IDENTITY:0:8})"
fi
