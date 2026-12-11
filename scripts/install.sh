#!/bin/zsh
# One-command installer for Tape developer testers (idempotent, safe to re-run).
#
#   ./scripts/install.sh          install prerequisites, download models, build and start Tape
#   ./scripts/install.sh --yes    forward --yes to `bun run tape:use` (non-interactive runs)
#   ./scripts/install.sh --help   show this message
#
# Environment overrides (for isolated testing; set TAPE_INSTALL_TAPE_USE whenever TAPE_MODELS_DIR is set):
#   TAPE_MODELS_DIR          where models are stored (default: ~/Library/Application Support/Tape/models)
#   TAPE_WHISPER_MODEL_URL   override download URL for ggml-large-v3-turbo.bin
#   TAPE_VAD_MODEL_URL       override download URL for ggml-silero-v5.1.2.bin
#   TAPE_INSTALL_TAPE_USE    executable to run instead of `bun run tape:use`
[ -n "${ZSH_VERSION:-}" ] || exec /bin/zsh "$0" "$@"
set -euo pipefail

# ---------- pinned models (shared with #17 in-app setup — keep URLs and SHA-256s in sync) ----------
# URLs name a Hugging Face commit, not `main`, so the bytes behind them cannot drift from the SHA-256.
WHISPER_MODEL_FILE="ggml-large-v3-turbo.bin"
WHISPER_MODEL_URL="${TAPE_WHISPER_MODEL_URL:-https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-large-v3-turbo.bin}"
WHISPER_MODEL_SHA256="1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69"

VAD_MODEL_FILE="ggml-silero-v5.1.2.bin"
VAD_MODEL_URL="${TAPE_VAD_MODEL_URL:-https://huggingface.co/ggml-org/whisper-vad/resolve/9ffd54a1e1ee413ddf265af9913beaf518d1639b/ggml-silero-v5.1.2.bin}"
VAD_MODEL_SHA256="29940d98d42b91fbd05ce489f3ecf7c72f0a42f027e4875919a28fb4c04ea2cf"

MIN_MACOS_MAJOR=15
MIN_SWIFT_MAJOR=6
MIN_NODE_MAJOR=22
MIN_NODE_MINOR=18

# ---------- arguments ----------
YES=0
for arg in "$@"; do
  case "$arg" in
    --yes) YES=1 ;;
    -h|--help) sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

step() { print -Pn "%F{cyan}▸%f "; print -r -- "$*"; }
note() { print -Pn "  %F{245}"; print -rn -- "$*"; print -P "%f"; }
warn() { print -Pn "%F{yellow}!%f " >&2; print -r -- "$*" >&2; }
die() { print -Pn "%F{red}✗%f " >&2; print -r -- "$*" >&2; exit 1; }

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
[[ -f "$ROOT/package.json" && -f "$ROOT/scripts/tape-use.sh" ]] || die "$ROOT is not a Tape checkout"

DEFAULT_MODELS_DIR="$HOME/Library/Application Support/Tape/models"
MODELS_DIR="${${TAPE_MODELS_DIR:-$DEFAULT_MODELS_DIR}%/}"

if [[ "$MODELS_DIR" != "$DEFAULT_MODELS_DIR" && -z "${TAPE_INSTALL_TAPE_USE:-}" ]]; then
  die "TAPE_MODELS_DIR ($MODELS_DIR) differs from $DEFAULT_MODELS_DIR, where Tape.app reads models.
  For isolated testing, also set TAPE_INSTALL_TAPE_USE so the running Tape on this Mac is not switched."
fi

if [[ ! -t 0 ]] && (( ! YES )) && [[ -z "${TAPE_INSTALL_TAPE_USE:-}" ]]; then
  die "not run from a terminal, so not installing.
  This stops any Tape running on this Mac and starts it from $ROOT.
  Re-run with --yes only if the user asked, or set TAPE_MODELS_DIR and TAPE_INSTALL_TAPE_USE for an isolated test run."
fi

# ---------- platform checks ----------
step "Checking macOS, Apple silicon, and toolchain"

OS_NAME="$(uname -s)"
[[ "$OS_NAME" == "Darwin" ]] || die "Tape runs on macOS only (detected $OS_NAME)."

ARCH="$(uname -m)"
if [[ "$ARCH" != "arm64" ]]; then
  if [[ "$(sysctl -n hw.optional.arm64 2>/dev/null || true)" == "1" ]]; then
    die "This shell is running under Rosetta ($ARCH) on Apple silicon.
  Open a native arm64 terminal, or run: arch -arm64 ./scripts/install.sh"
  fi
  die "Tape requires Apple silicon (arm64); detected $ARCH."
fi

MACOS_VER="$(sw_vers -productVersion)"
MACOS_MAJOR="${MACOS_VER%%.*}"
if [[ "$MACOS_MAJOR" != <-> ]] || (( MACOS_MAJOR < MIN_MACOS_MAJOR )); then
  die "Tape requires macOS ${MIN_MACOS_MAJOR} or newer; detected macOS ${MACOS_VER}."
fi

if ! xcode-select -p >/dev/null 2>&1 || ! command -v swift >/dev/null 2>&1; then
  die "Xcode Command Line Tools (Swift ${MIN_SWIFT_MAJOR}+) are required to build Tape.app.
  Install them with: xcode-select --install
  Then re-run ./scripts/install.sh"
fi

SWIFT_VER_OUT="$(swift --version 2>/dev/null || true)"
SWIFT_MAJOR="$(print -r -- "$SWIFT_VER_OUT" | sed -n 's/.*Swift version \([0-9][0-9]*\)\..*/\1/p' | head -n 1)"
if [[ "$SWIFT_MAJOR" != <-> ]] || (( SWIFT_MAJOR < MIN_SWIFT_MAJOR )); then
  die "Swift ${MIN_SWIFT_MAJOR}+ (via Xcode Command Line Tools) is required to build Tape.app.
  Found: ${SWIFT_VER_OUT%%$'\n'*}
  Install or update with: xcode-select --install (or Software Update in System Settings)
  Then re-run ./scripts/install.sh"
fi

if ! command -v node >/dev/null 2>&1; then
  die "Node.js >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR} is required, but 'node' was not found on PATH.
  Install Node 22+ with Homebrew (brew install node), fnm (fnm install 22), nvm (nvm install 22), or https://nodejs.org
  Then re-run ./scripts/install.sh"
fi

check_node_bin() {
  local bin="$1" raw="" ver="" major="" rest="" minor="" ts_mode=""
  [[ -x "$bin" ]] || die "Node executable not found or not executable: $bin"
  raw="$("$bin" -v)"
  ver="${raw#v}"
  major="${ver%%.*}"
  rest="${ver#*.}"
  minor="${rest%%.*}"
  if [[ "$major" != <-> || "$minor" != <-> ]] ||
    (( major < MIN_NODE_MAJOR || (major == MIN_NODE_MAJOR && minor < MIN_NODE_MINOR) )); then
    die "Node.js >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR} is required; found ${raw} (${bin}).
  Upgrade with Homebrew (brew upgrade node), fnm (fnm install 22), nvm (nvm install 22), or https://nodejs.org
  Then re-run ./scripts/install.sh"
  fi
  ts_mode="$("$bin" -p 'process.features.typescript || ""' 2>/dev/null || true)"
  if [[ "$ts_mode" != "strip" && "$ts_mode" != "transform" ]]; then
    die "Node ${raw} (${bin}) cannot execute TypeScript natively with the current settings.
  Use Node >= 22.18 (avoid 23.0-23.5) and unset --no-experimental-strip-types in NODE_OPTIONS."
  fi
}

NODE_BIN="$(command -v node)"
check_node_bin "$NODE_BIN"
NODE_RAW="$("$NODE_BIN" -v)"
if [[ -n "${TAPE_NODE:-}" ]]; then
  check_node_bin "$TAPE_NODE"
fi

# Bun installs the dependencies and runs package.json scripts; Node runs Tape.
command -v bun >/dev/null 2>&1 || die "Bun installs Tape's dependencies, but 'bun' was not found on PATH.
  Install it with Homebrew (brew install oven-sh/bun/bun) or https://bun.com/docs/installation
  Then re-run ./scripts/install.sh"

note "macOS $MACOS_VER ($ARCH), Swift ${SWIFT_MAJOR}+, Node $NODE_RAW"

# ---------- Homebrew dependencies ----------
step "Checking whisper-cpp and ffmpeg"

MISSING_FORMULAE=()
command -v whisper-cli >/dev/null 2>&1 || MISSING_FORMULAE+=(whisper-cpp)
if ! command -v ffmpeg >/dev/null 2>&1 || ! command -v ffprobe >/dev/null 2>&1; then
  MISSING_FORMULAE+=(ffmpeg)
fi

if (( ${#MISSING_FORMULAE} )); then
  if ! command -v brew >/dev/null 2>&1; then
    if [[ -x /opt/homebrew/bin/brew ]]; then
      die "Homebrew is installed at /opt/homebrew/bin/brew, but it is not on PATH.
  Run: eval \"\$(/opt/homebrew/bin/brew shellenv)\"
  Then re-run ./scripts/install.sh"
    fi
    die "Homebrew is required to install: ${MISSING_FORMULAE[*]}.
  Install Homebrew from https://brew.sh, then re-run ./scripts/install.sh"
  fi
  step "Installing via Homebrew: ${MISSING_FORMULAE[*]}"
  brew install "${MISSING_FORMULAE[@]}"
  for bin in whisper-cli ffmpeg ffprobe; do
    command -v "$bin" >/dev/null 2>&1 ||
      die "'$bin' is still not on PATH after brew install (check Homebrew PATH or run: brew link whisper-cpp ffmpeg)."
  done
else
  note "whisper-cli, ffmpeg, and ffprobe already installed"
fi

WHISPER_HELP="$(whisper-cli --help 2>&1 || true)"
if [[ "$WHISPER_HELP" != *"--vad"* ]]; then
  die "whisper-cli is too old (missing --vad support, added in whisper.cpp 1.7.6).
  Upgrade with: brew upgrade whisper-cpp
  Then re-run ./scripts/install.sh"
fi

# ---------- models ----------
sha256_of() {
  local file="$1" hash=""
  if [[ -x /usr/bin/openssl ]]; then
    hash="$(/usr/bin/openssl dgst -sha256 -r "$file" | awk '{print $1}')" || die "Failed to compute SHA-256 of $file"
  else
    hash="$(shasum -a 256 "$file" | awk '{print $1}')" || die "Failed to compute SHA-256 of $file"
  fi
  [[ ${#hash} -eq 64 && "$hash" != *[^0-9a-f]* ]] || die "Unexpected SHA-256 output for $file: $hash"
  print -r -- "$hash"
}

FETCH_HTTP_CODE=""
fetch_file() {
  local url="$1" out="$2" resume="$3"
  local -a curl_args=(--fail --location --retry 3 --retry-delay 2 --write-out '%{http_code}')
  if [[ ! -t 2 ]]; then
    curl_args+=(--no-progress-meter --show-error)
  fi
  if (( resume )); then
    curl_args+=(-C -)
  fi
  local rc=0
  FETCH_HTTP_CODE="$(curl "${curl_args[@]}" -o "$out" "$url")" || rc=$?
  return $rc
}

ensure_model() {
  local filename="$1" url="$2" expected="$3"
  local dest="$MODELS_DIR/$filename"
  local part="$dest.part"
  local actual=""
  local resumed=0
  local rc=0

  [[ ! -d "$dest" ]] || die "$dest is a directory; remove it and re-run ./scripts/install.sh"
  [[ ! -d "$part" ]] || die "$part is a directory; remove it and re-run ./scripts/install.sh"

  if [[ -f "$dest" ]]; then
    actual="$(sha256_of "$dest")"
    if [[ "$actual" == "$expected" ]]; then
      rm -f "$part"
      note "$filename already present and verified"
      return 0
    fi
    warn "$filename failed SHA-256 check (got $actual, expected $expected); re-downloading"
  fi

  if [[ -s "$part" ]]; then
    actual="$(sha256_of "$part")"
    if [[ "$actual" == "$expected" ]]; then
      mv -f "$part" "$dest"
      note "$filename verified from existing partial download"
      return 0
    fi
    resumed=1
    step "Resuming $filename"
  else
    rm -f "$part"
    step "Downloading $filename"
  fi

  rc=0
  fetch_file "$url" "$part" "$resumed" || rc=$?
  if (( rc != 0 )); then
    # Restart from zero only on confirmed range rejection (CURLE_RANGE_ERROR=33 or HTTP 416).
    # Transient network failures keep the partial file so the next run resumes cleanly.
    if (( resumed )) && [[ "$rc" -eq 33 || "$FETCH_HTTP_CODE" == "416" ]]; then
      warn "Resume rejected for $filename (curl exit $rc, HTTP ${FETCH_HTTP_CODE:-000}); restarting download from scratch"
      rm -f "$part"
      resumed=0
      rc=0
      fetch_file "$url" "$part" 0 || rc=$?
      (( rc == 0 )) || die "Failed to download $filename from $url (curl exit $rc, HTTP ${FETCH_HTTP_CODE:-000})."
    else
      die "Failed to download $filename from $url (curl exit $rc, HTTP ${FETCH_HTTP_CODE:-000}). Partial download kept; re-run ./scripts/install.sh to resume."
    fi
  fi

  actual="$(sha256_of "$part")"
  if [[ "$actual" != "$expected" ]] && (( resumed )); then
    warn "Resumed $filename failed SHA-256 check (got $actual); restarting download from scratch"
    rm -f "$part"
    rc=0
    fetch_file "$url" "$part" 0 || rc=$?
    (( rc == 0 )) || die "Failed to download $filename from $url (curl exit $rc, HTTP ${FETCH_HTTP_CODE:-000})."
    actual="$(sha256_of "$part")"
  fi

  if [[ "$actual" != "$expected" ]]; then
    rm -f "$part"
    die "SHA-256 mismatch for $filename (got $actual, expected $expected). Removed corrupt download; re-run ./scripts/install.sh to retry."
  fi

  mv -f "$part" "$dest"
  note "$filename verified"
}

step "Checking speech and VAD models ($MODELS_DIR)"
mkdir -p "$MODELS_DIR"
LOCK="$MODELS_DIR/.install.lock"
mkdir "$LOCK" 2>/dev/null || die "another install.sh is running for $MODELS_DIR (remove $LOCK if it is stale)"
cleanup_lock() { rmdir "$LOCK" 2>/dev/null || true; }
trap cleanup_lock EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

ensure_model "$WHISPER_MODEL_FILE" "$WHISPER_MODEL_URL" "$WHISPER_MODEL_SHA256"
ensure_model "$VAD_MODEL_FILE" "$VAD_MODEL_URL" "$VAD_MODEL_SHA256"

cleanup_lock
trap - EXIT INT TERM

# ---------- bun install & tape:use ----------
step "Installing dependencies"
(cd "$ROOT" && bun install --silent)

step "Building and starting Tape"
if [[ -n "${TAPE_INSTALL_TAPE_USE:-}" ]]; then
  if (( YES )); then
    (cd "$ROOT" && "$TAPE_INSTALL_TAPE_USE" --yes)
  else
    (cd "$ROOT" && "$TAPE_INSTALL_TAPE_USE")
  fi
elif (( YES )); then
  (cd "$ROOT" && bun run tape:use -- --yes)
else
  (cd "$ROOT" && bun run tape:use)
fi

print ""
print -Pn "%F{green}✓%f "; print -r -- "Tape is installed and running. Remaining steps:"
print -r -- "  1. Permissions: on your first recording, grant Microphone and Screen & System Audio Recording to Tape, then quit and reopen it."
print -r -- "  2. Extension: open chrome://extensions, enable Developer mode, click Load unpacked, and select:"
print -r -- "       ~/Library/Application Support/Tape/extension  (press Cmd+Shift+G in the file dialog)"
print -r -- "  3. Connect Agent: click the Tape menu bar icon -> Connect Agent... (or run: open tape://connect)"
