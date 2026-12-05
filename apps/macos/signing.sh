#!/bin/zsh
# Prints the SHA-1 of a local code-signing identity for Tape.app, creating it on first use.
#
# Ad hoc signatures change with every build, and macOS ties Microphone and Screen Recording grants
# to the signature, so each rebuild asked again. Signing with one self-signed certificate keeps the
# app's designated requirement (identifier + certificate) the same across builds and worktrees.
#
# The identity lives in its own keychain with a generated password, so signing never prompts.
# Remove it with: security delete-keychain "$HOME/Library/Application Support/Tape/signing/tape-signing.keychain-db"
set -euo pipefail

DIR="$HOME/Library/Application Support/Tape/signing"
KC="$DIR/tape-signing.keychain-db"
PWF="$DIR/password"
NAME="Tape Local Signing"

if [[ ! -f "$KC" ]]; then
  mkdir -p "$DIR"
  chmod 700 "$DIR"
  TMP="$(mktemp -d)"
  trap 'rm -rf "$TMP"' EXIT
  /usr/bin/openssl rand -hex 24 > "$PWF"
  chmod 600 "$PWF"
  cat > "$TMP/cert.cnf" <<CNF
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = $NAME
[ext]
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
CNF
  # /usr/bin/openssl is LibreSSL; its PKCS#12 output is one `security import` reads.
  /usr/bin/openssl req -x509 -newkey rsa:2048 -nodes -days 7300 -config "$TMP/cert.cnf" \
    -keyout "$TMP/key.pem" -out "$TMP/cert.pem" 2>/dev/null
  /usr/bin/openssl pkcs12 -export -inkey "$TMP/key.pem" -in "$TMP/cert.pem" -out "$TMP/id.p12" -passout pass:tape
  security create-keychain -p "$(cat "$PWF")" "$KC"
  security set-keychain-settings "$KC" # no auto-lock
  security unlock-keychain -p "$(cat "$PWF")" "$KC"
  security import "$TMP/id.p12" -k "$KC" -P tape -T /usr/bin/codesign >/dev/null
  security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$(cat "$PWF")" "$KC" >/dev/null
fi

# codesign finds identities only in keychains on the user's search list.
if ! security list-keychains -d user | grep -qF "$KC"; then
  typeset -a current
  current=("${(@f)$(security list-keychains -d user | sed -e 's/^ *"//' -e 's/"$//')}")
  security list-keychains -d user -s "${current[@]}" "$KC"
fi
security unlock-keychain -p "$(cat "$PWF")" "$KC"

security find-identity -p codesigning "$KC" | awk -v n="\"$NAME\"" 'index($0, n) { print $2; exit }'
