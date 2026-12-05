#!/bin/zsh
# Builds Tape.app and installs it to ~/Applications.
# The app starts the Node daemon from this checkout, so it records where the repo and node live.
set -euo pipefail

APP_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$APP_DIR/../.." && pwd)"
NODE="${TAPE_NODE:-$(realpath "$(command -v node)")}"
DEST="${TAPE_APP_DEST:-$HOME/Applications}"
BUNDLE="$APP_DIR/dist/Tape.app"

cd "$APP_DIR"
swift build -c release
BIN="$(swift build -c release --show-bin-path)/Tape"

rm -rf "$BUNDLE"
mkdir -p "$BUNDLE/Contents/MacOS" "$BUNDLE/Contents/Resources"
cp "$BIN" "$BUNDLE/Contents/MacOS/Tape"
# Rendered by assets/brand/render-icons.swift.
cp "$APP_DIR/Resources/AppIcon.icns" "$BUNDLE/Contents/Resources/AppIcon.icns"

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
  <key>TapeRoot</key><string>$ROOT</string>
</dict>
</plist>
PLIST

codesign --force --sign - --identifier app.tape.recorder "$BUNDLE"

mkdir -p "$DEST"
rm -rf "$DEST/Tape.app"
cp -R "$BUNDLE" "$DEST/Tape.app"
echo "Installed $DEST/Tape.app (node: $NODE, repo: $ROOT)"
