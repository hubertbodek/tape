#!/bin/zsh
# Sign a staged Tape.app, inside out. Used by build.sh and the release workflow's signing runner.
set -euo pipefail

MODE="${1:?usage: sign-bundle.sh <dev|release> <Tape.app>}"
BUNDLE="${2:?Tape.app path is required}"
IDENTITY="${TAPE_SIGN_IDENTITY:?select a signing identity or - for ad hoc}"
HERE="$(cd "$(dirname "$0")" && pwd)"

SIGN_FLAGS=()
APP_ENTITLEMENTS=()
NODE_ENTITLEMENTS=()
if [[ "$MODE" == release ]]; then
  # Match the exact certificate name or SHA-1. Only a valid Developer ID Application identity
  # can request a secure timestamp. The local override exercises hardening without Apple credentials.
  IDENTITIES=""
  if [[ "$IDENTITY" != - ]]; then
    IDENTITIES="$(security find-identity -v -p codesigning)"
  fi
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

SPARKLE="$BUNDLE/Contents/Frameworks/Sparkle.framework"
# Autoupdate's ad hoc identifier carries a hash; Sparkle's own builds name it like this.
sign --identifier org.sparkle-project.Sparkle.Autoupdate "$SPARKLE/Versions/B/Autoupdate"
sign "$SPARKLE/Versions/B/Updater.app"
sign "$SPARKLE"

if [[ "$MODE" == release ]]; then
  HELPERS="$BUNDLE/Contents/Helpers"
  if (( ${#NODE_ENTITLEMENTS} )); then
    sign --identifier app.tape.recorder.node "${NODE_ENTITLEMENTS[@]}" "$HELPERS/node"
  fi
  for tool in ffmpeg ffprobe whisper-cli whisper-server; do
    sign --identifier "app.tape.recorder.$tool" "$HELPERS/$tool"
  done
fi
sign --identifier app.tape.recorder "${APP_ENTITLEMENTS[@]}" "$BUNDLE"
