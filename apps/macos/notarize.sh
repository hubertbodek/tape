#!/bin/bash
# Release workflow helper. Submit a signed app (in a ZIP) or DMG, staple and assess it.
set -euo pipefail

TARGET="${1:?usage: notarize.sh <Tape.app|Tape.dmg>}"
umask 077
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

case "$TARGET" in
  *.app)
    ARCHIVE="$WORK/Tape.zip"
    ditto -c -k --keepParent "$TARGET" "$ARCHIVE"
    ASSESS=(-a -vv)
    ;;
  *.dmg)
    ARCHIVE="$TARGET"
    # Gatekeeper's install assessment is for installer packages. A DMG uses its primary signature.
    ASSESS=(-a -vv -t open --context context:primary-signature)
    ;;
  *) echo "error: expected an app bundle or disk image" >&2; exit 2 ;;
esac

printf '%s\n' "${TAPE_NOTARY_KEY:?}" > "$WORK/AuthKey.p8"
unset TAPE_NOTARY_KEY
AUTH=(--key "$WORK/AuthKey.p8" --key-id "${TAPE_NOTARY_KEY_ID:?}" --issuer "${TAPE_NOTARY_ISSUER_ID:?}")
STATUS=0
xcrun notarytool submit "$ARCHIVE" "${AUTH[@]}" --wait --output-format json > "$WORK/submission.json" || STATUS=$?
cat "$WORK/submission.json"
RESULT="$(plutil -extract status raw -o - "$WORK/submission.json" 2>/dev/null || true)"
if [[ "$STATUS" != 0 || "$RESULT" != Accepted ]]; then
  ID="$(plutil -extract id raw -o - "$WORK/submission.json" 2>/dev/null || true)"
  [[ -z "$ID" ]] || xcrun notarytool log "$ID" "${AUTH[@]}" || true
  echo "error: Apple notarization did not accept $TARGET" >&2
  exit 1
fi

xcrun stapler staple "$TARGET"
xcrun stapler validate "$TARGET"
ASSESSMENT="$(LC_ALL=C spctl "${ASSESS[@]}" "$TARGET" 2>&1)" || {
  echo "$ASSESSMENT" >&2
  exit 1
}
echo "$ASSESSMENT"
grep -qx 'source=Notarized Developer ID' <<< "$ASSESSMENT"
