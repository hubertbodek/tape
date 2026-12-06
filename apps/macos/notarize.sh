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
# Keep normal output so the submission ID reaches the Actions log before the wait ends.
if ! xcrun notarytool submit "$ARCHIVE" "${AUTH[@]}" --wait --timeout 60m --no-progress | tee "$WORK/submission.log" ||
   ! grep -Eq '^[[:space:]]*status: Accepted[[:space:]]*$' "$WORK/submission.log"; then
  ID="$(awk '$1 == "id:" { print $2; exit }' "$WORK/submission.log")"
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
