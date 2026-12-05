#!/bin/zsh
# Builds Tape.app and installs it to ~/Applications.
#
#   build.sh [swift-package-dir]   build from that apps/macos (default: this one) and install
#   build.sh --hash [dir]          print the build fingerprint and exit (`tape:use` skips a build
#                                  when the installed app already has it)
#
# The app starts the Node daemon from TapeRoot: a stable link that `npm run tape:use` points at the
# live checkout, so switching worktrees needs no rebuild unless the Swift code differs.
# It is signed with a local identity (signing.sh), so macOS keeps its permissions across builds.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
HASH_ONLY=0
if [[ "${1:-}" == "--hash" ]]; then
  HASH_ONLY=1
  shift
fi
SRC="$(cd "${1:-$HERE}" && pwd)"
NODE="${TAPE_NODE:-$(realpath "$(command -v node)")}"
DEST="${TAPE_APP_DEST:-$HOME/Applications}"
LINK="${TAPE_ROOT_LINK:-$HOME/Library/Application Support/Tape/checkout}"

fingerprint() {
  {
    (cd "$SRC" && find Sources Resources Package.swift -type f ! -name .DS_Store | LC_ALL=C sort | xargs shasum)
    shasum "$HERE/build.sh" "$HERE/signing.sh" | cut -d' ' -f1
    print -r -- "$NODE" "$LINK"
  } | shasum | cut -c1-12
}
BUILD_HASH="$(fingerprint)"
if (( HASH_ONLY )); then
  print -r -- "$BUILD_HASH"
  exit 0
fi

# Built on its own, the app still needs the link; point it at the checkout being built.
if [[ ! -e "$LINK" ]]; then
  mkdir -p "$(dirname "$LINK")"
  ln -sfn "$(cd "$SRC/../.." && pwd)" "$LINK"
fi

IDENTITY="${TAPE_SIGN_IDENTITY:-}"
if [[ -z "$IDENTITY" ]]; then
  IDENTITY="$("$HERE/signing.sh" 2>/dev/null || true)"
  [[ -n "$IDENTITY" ]] || { echo "warning: no local signing identity; signing ad hoc (macOS will ask for permissions again)" >&2; IDENTITY="-"; }
fi

cd "$SRC"
swift build -c release
BIN="$(swift build -c release --show-bin-path)/Tape"

# Stage outside the repo: a Tape.app left in a worktree gets registered with Launch Services and
# can end up answering tape:// links instead of the installed one.
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
BUNDLE="$STAGE/Tape.app"
mkdir -p "$BUNDLE/Contents/MacOS" "$BUNDLE/Contents/Resources"
cp "$BIN" "$BUNDLE/Contents/MacOS/Tape"
# Rendered by assets/brand/render-icons.swift.
cp "$SRC/Resources/AppIcon.icns" "$BUNDLE/Contents/Resources/AppIcon.icns"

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
  <key>CFBundleShortVersionString</key><string>0.1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>15.0</string>
  <key>LSUIElement</key><true/>
  <key>NSMicrophoneUsageDescription</key><string>Tape records your voice so agents can read what you meant.</string>
  <key>CFBundleURLTypes</key>
  <array><dict><key>CFBundleURLName</key><string>Tape</string><key>CFBundleURLSchemes</key><array><string>tape</string></array></dict></array>
  <key>TapeNode</key><string>$NODE</string>
  <key>TapeRoot</key><string>$LINK</string>
  <key>TapeBuildHash</key><string>$BUILD_HASH</string>
</dict>
</plist>
PLIST

codesign --force --sign "$IDENTITY" --identifier app.tape.recorder "$BUNDLE"

mkdir -p "$DEST"
rm -rf "$DEST/Tape.app"
ditto "$BUNDLE" "$DEST/Tape.app"
echo "Installed $DEST/Tape.app (build $BUILD_HASH, node: $NODE, repo: $LINK, signed: ${IDENTITY:0:8})"
