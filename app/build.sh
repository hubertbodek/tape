#!/bin/zsh
# Builds Tasma.app and installs it to ~/Applications.
# The app starts the Node daemon from this checkout, so it records where the repo and node live.
set -euo pipefail

APP_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$APP_DIR/.." && pwd)"
NODE="${TASMA_NODE:-$(realpath "$(command -v node)")}"
DEST="${TASMA_APP_DEST:-$HOME/Applications}"
BUNDLE="$APP_DIR/dist/Tasma.app"

cd "$APP_DIR"
swift build -c release
BIN="$(swift build -c release --show-bin-path)/Tasma"

rm -rf "$BUNDLE"
mkdir -p "$BUNDLE/Contents/MacOS" "$BUNDLE/Contents/Resources"
cp "$BIN" "$BUNDLE/Contents/MacOS/Tasma"

cat > "$BUNDLE/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>app.tasma.recorder</string>
  <key>CFBundleName</key><string>Tasma</string>
  <key>CFBundleDisplayName</key><string>Tasma</string>
  <key>CFBundleExecutable</key><string>Tasma</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>0.1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>15.0</string>
  <key>LSUIElement</key><true/>
  <key>NSMicrophoneUsageDescription</key><string>Tasma records your voice so agents can read what you meant.</string>
  <key>CFBundleURLTypes</key>
  <array><dict><key>CFBundleURLName</key><string>Tasma</string><key>CFBundleURLSchemes</key><array><string>tasma</string></array></dict></array>
  <key>TasmaNode</key><string>$NODE</string>
  <key>TasmaRoot</key><string>$ROOT</string>
</dict>
</plist>
PLIST

codesign --force --sign - --identifier app.tasma.recorder "$BUNDLE"

mkdir -p "$DEST"
rm -rf "$DEST/Tasma.app"
cp -R "$BUNDLE" "$DEST/Tasma.app"
echo "Installed $DEST/Tasma.app (node: $NODE, repo: $ROOT)"
